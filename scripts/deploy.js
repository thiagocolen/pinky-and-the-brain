import { execSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");
const terraformDir = path.join(projectRoot, "terraform");

// Load environment variables from .env if present
const envPath = path.join(projectRoot, ".env");
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

console.log("🚀 Starting Deployment Process...");

// The tag the deployment will run. It has to change whenever the image changes:
// Terraform decides whether to roll the service by comparing the `image` string,
// and `:latest` is a constant — pushing new content to it produces no diff, so the
// apply no-ops and the service goes on serving what it last pulled while the new
// image sits unused in ECR. That is the trap PR #48 hit on ECS, where the fix was
// to force a new deployment after the fact; making the tag itself immutable fixes
// it at the source and works the same way for anything that reads the tag.
//
// A dirty tree gets a timestamp appended rather than being rejected — deploying
// uncommitted work is normal while iterating. The suffix is not cosmetic: without
// it, every dirty deploy would carry the same commit tag, the `image` string would
// stop changing, and the no-op this whole scheme exists to prevent would be back.
// The tag also stops claiming to be a commit that does not contain what shipped.
const timestamp = () => new Date().toISOString().replace(/[:.]/g, "-");

let imageTag;
try {
  const head = execSync("git rev-parse --short HEAD", { cwd: projectRoot }).toString().trim();
  const dirty = execSync("git status --porcelain", { cwd: projectRoot }).toString().trim() !== "";
  imageTag = head && dirty ? `${head}-dirty-${timestamp()}` : head;
} catch {
  imageTag = "";
}
if (!imageTag) {
  imageTag = timestamp();
  console.log(`   No git commit available; falling back to a timestamp tag.`);
}

try {
  // 1. Initialize Terraform
  console.log("\n1. Initializing Terraform...");
  execSync("terraform init", { cwd: terraformDir, stdio: "inherit" });

  // 2. Provision ECR Repository first (Targeted Apply for Bootstrapping)
  console.log("\n2. Provisioning ECR Repository...");
  let baseVars = ` -var="image_tag=${imageTag}"`;
  if (process.env.LANGCHAIN_TRACING_V2) {
    baseVars += ` -var="langchain_tracing_v2=${process.env.LANGCHAIN_TRACING_V2}"`;
  }
  if (process.env.LANGCHAIN_API_KEY) {
    baseVars += ` -var="langchain_api_key=${process.env.LANGCHAIN_API_KEY}"`;
  }
  if (process.env.LANGCHAIN_PROJECT) {
    baseVars += ` -var="langchain_project=${process.env.LANGCHAIN_PROJECT}"`;
  }

  execSync(`terraform apply -target=aws_ecr_repository.agent_server -auto-approve${baseVars}`, {
    cwd: terraformDir,
    stdio: "inherit"
  });

  // 3. Retrieve ECR URL from Terraform output
  console.log("\n3. Retrieving ECR URL...");
  const ecrUrlBuffer = execSync("terraform output -raw ecr_repository_url", { cwd: terraformDir });
  const ecrUrl = ecrUrlBuffer.toString().trim();
  if (!ecrUrl) {
    throw new Error("Could not retrieve ECR repository URL from Terraform outputs.");
  }
  console.log(`ECR Repository URL: ${ecrUrl}`);

  // 4. Build TypeScript and Docker Image
  console.log("\n4. Compiling TS files...");
  execSync("npm run build", { cwd: projectRoot, stdio: "inherit" });

  // The knowledge store is data, not code: `npm run build` is plain `tsc` and
  // does not produce it, and this script has never run `ingest`. Checked here
  // rather than only in the Dockerfile so the failure arrives before the image
  // build, and reports *what* is about to ship rather than merely that a file
  // exists — a store that silently lost an area is as broken as a missing one.
  console.log("\n5. Verifying knowledge store...");
  const storePath = path.join(projectRoot, "src", "storage", "knowledge-store.json");
  if (!fs.existsSync(storePath)) {
    throw new Error(
      `Knowledge store not found at ${storePath}.\n` +
        `The agent would deploy with no content. Run 'npm run build && npm run ingest' first.`
    );
  }
  const chunks = JSON.parse(fs.readFileSync(storePath, "utf-8"));
  if (!Array.isArray(chunks) || chunks.length === 0) {
    throw new Error(`Knowledge store at ${storePath} is empty. Re-run 'npm run ingest'.`);
  }
  const byArea = {};
  for (const chunk of chunks) byArea[chunk.area] = (byArea[chunk.area] || 0) + 1;
  console.log(`   ${chunks.length} chunks, ingested ${fs.statSync(storePath).mtime.toISOString()}`);
  for (const [area, count] of Object.entries(byArea).sort()) {
    console.log(`   - ${area}: ${count}`);
  }

  console.log("\n6. Building Docker Image...");
  execSync("docker build -t pinky-and-the-brain-agents-server .", { cwd: projectRoot, stdio: "inherit" });

  // 5. Authenticate with ECR and push image
  console.log("\n7. Logging in to AWS ECR...");
  
  // Extract region and registry domain dynamically from ECR URL
  // ecrUrl format: <account-id>.dkr.ecr.<region>.amazonaws.com/<repository-name>
  const ecrMatch = ecrUrl.match(/^([^.]+)\.dkr\.ecr\.([^.]+)\.amazonaws\.com/);
  if (!ecrMatch) {
    throw new Error(`Failed to parse region and registry from ECR URL: ${ecrUrl}`);
  }
  const registry = `${ecrMatch[1]}.dkr.ecr.${ecrMatch[2]}.amazonaws.com`;
  const region = ecrMatch[2];

  execSync(`aws ecr get-login-password --region ${region} | docker login --username AWS --password-stdin ${registry}`, {
    stdio: "inherit"
  });

  // Both tags are pushed: `:<commit>` is what Terraform pins the deployment to, and
  // `:latest` is kept as a convenience for pulling the current build by hand.
  // Nothing in the infrastructure references `:latest` any more.
  console.log(`\n8. Pushing image to ECR (tags: latest, ${imageTag})...`);
  execSync(`docker tag pinky-and-the-brain-agents-server:latest ${ecrUrl}:latest`, { stdio: "inherit" });
  execSync(`docker tag pinky-and-the-brain-agents-server:latest ${ecrUrl}:${imageTag}`, { stdio: "inherit" });
  execSync(`docker push ${ecrUrl}:latest`, { stdio: "inherit" });
  execSync(`docker push ${ecrUrl}:${imageTag}`, { stdio: "inherit" });

  // 6. Complete Terraform Apply (Lightsail container service and CloudFront)
  //
  // No forced roll is needed after this. The deployment pins `:${imageTag}`, which
  // changes every build, so Terraform sees a real diff in the container image and
  // creates a new deployment version as part of the apply. That is the whole point
  // of the immutable tag: the predecessor pinned `:latest`, a constant string, so
  // the apply was a no-op for the service and it went on running the image it had
  // already pulled while the new one sat unused in ECR — which had to be papered
  // over with an explicit `update-service --force-new-deployment` call here.
  console.log("\n9. Applying the rest of the stack...");
  execSync(`terraform apply -auto-approve${baseVars}`, { cwd: terraformDir, stdio: "inherit" });

  const lightsailUrl = execSync("terraform output -raw lightsail_service_url", { cwd: terraformDir })
    .toString()
    .trim();
  console.log(`\n✔ Deployment completed successfully! (image tag: ${imageTag})`);
  console.log(`   Lightsail endpoint: ${lightsailUrl}`);
  console.log(`   Verify it directly before trusting the CloudFront path: curl ${lightsailUrl}health`);
} catch (error) {
  console.error("\n❌ Deployment failed:", error.message);
  process.exit(1);
}

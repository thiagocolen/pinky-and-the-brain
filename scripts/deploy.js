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

console.log("🚀 Starting App Runner Deployment Process...");

try {
  // 1. Initialize Terraform
  console.log("\n1. Initializing Terraform...");
  execSync("terraform init", { cwd: terraformDir, stdio: "inherit" });

  // 2. Provision ECR Repository first (Targeted Apply for Bootstrapping)
  console.log("\n2. Provisioning ECR Repository...");
  let baseVars = "";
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

  console.log("\n8. Pushing image to ECR...");
  execSync(`docker tag pinky-and-the-brain-agents-server:latest ${ecrUrl}:latest`, { stdio: "inherit" });
  execSync(`docker push ${ecrUrl}:latest`, { stdio: "inherit" });

  // 6. Complete Terraform Apply (Provision App Runner Service)
  console.log("\n9. Provisioning App Runner Service...");
  execSync(`terraform apply -auto-approve${baseVars}`, { cwd: terraformDir, stdio: "inherit" });

  // The task definition pins the image as `:latest` (terraform/main.tf), which is a
  // constant string. Pushing new content to that tag changes nothing Terraform can
  // see, so the apply above is a no-op for the service and ECS goes on running the
  // image it pulled during its last roll — the new image just sits in ECR, unused.
  // Deploys only appeared to work before because unrelated edits (a changed secret)
  // happened to bump the task revision. Forcing a deployment is what actually makes
  // the service pull what we just pushed.
  //
  // The region is parsed from the cluster ARN rather than reusing `region` above:
  // that one belongs to ECR, and the ECS resources live in a different region.
  console.log("\n10. Forcing ECS to pull the new image...");
  const clusterArn = execSync("terraform output -raw ecs_cluster_arn", { cwd: terraformDir })
    .toString()
    .trim();
  const serviceName = execSync("terraform output -raw ecs_service_name", { cwd: terraformDir })
    .toString()
    .trim();
  const ecsRegion = clusterArn.split(":")[3];
  if (!ecsRegion) {
    throw new Error(`Could not parse a region from the ECS cluster ARN: ${clusterArn}`);
  }
  execSync(
    `aws ecs update-service --region ${ecsRegion} --cluster ${clusterArn} ` +
      `--service ${serviceName} --force-new-deployment ` +
      `--query "service.deployments[0].{status:status,rollout:rolloutState}" --output json`,
    { stdio: "inherit" }
  );
  console.log(
    `\n   ECS is rolling onto the new image. It takes a minute or two; watch it with:\n` +
      `   aws ecs describe-services --region ${ecsRegion} --cluster ${clusterArn} --services ${serviceName} --query "services[0].deployments"`
  );

  console.log("\n✔ App Runner Deployment completed successfully!");
} catch (error) {
  console.error("\n❌ Deployment failed:", error.message);
  process.exit(1);
}

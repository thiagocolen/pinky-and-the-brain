import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { config } from "../config.js";
import { Readable } from "stream";
import { logger } from "../utils/logger.js";

export class S3Wrapper {
  private s3?: S3Client;
  private useMock: boolean;
  private mockStore = new Map<string, any>();
  // The credential resolution is deferred to the first real operation, because
  // the SDK resolves lazily; this records whether that check has run.
  private credentialsChecked = false;

  constructor(options: { mock?: boolean } = {}) {
    // Force the in-memory mock only when explicitly asked. Otherwise build a
    // real client and let the AWS SDK's default provider chain resolve
    // credentials — environment variables, the shared credentials/config files,
    // SSO and AWS_PROFILE, ECS container roles, EC2 instance roles. The previous
    // gate looked at two env vars alone, so a machine authenticated by
    // `aws configure`/SSO (no AWS_ACCESS_KEY_ID in the environment) was wrongly
    // judged credential-less and every upload was silently dropped into a Map
    // that vanished on exit — while the caller was told it had "succeeded".
    this.useMock = options.mock === true;
    if (!this.useMock) {
      // `followRegionRedirects` makes the client re-issue against the region S3
      // reports if the bucket is not where `s3Region` says — the state store is
      // region-split from the SSM region, and this keeps a moved bucket working.
      this.s3 = new S3Client({ region: config.s3Region, followRegionRedirects: true });
    }
  }

  /** True once we know the wrapper is backed by the in-memory mock, not S3. */
  public get usingMock(): boolean {
    return this.useMock;
  }

  /**
   * Resolves credentials once, lazily, and reports whether real S3 is usable.
   *
   * The SDK resolves credentials at call time rather than at construction, so
   * this is the first point at which "no credentials" can actually surface. When
   * it does — an offline machine, or a contributor with no AWS at all — we fall
   * back to the in-memory mock so `ingest` still runs end to end, and we say so
   * honestly rather than claiming an upload that never happened.
   */
  private async ready(): Promise<boolean> {
    if (this.useMock) return false;
    if (this.credentialsChecked) return true;
    this.credentialsChecked = true;
    try {
      await this.s3!.config.credentials();
      return true;
    } catch (e: any) {
      this.useMock = true;
      this.s3 = undefined;
      logger.warn(
        `[STORAGE] No usable AWS credentials (${e.message}). S3 storage will use a local in-memory fallback.`
      );
      return false;
    }
  }

  public async uploadState(key: string, data: any): Promise<void> {
    if (!(await this.ready())) {
      this.mockStore.set(key, data);
      return;
    }
    const payload = JSON.stringify(data);
    await this.s3!.send(
      new PutObjectCommand({
        Bucket: config.bucketName,
        Key: key,
        Body: payload,
        ContentType: "application/json",
      })
    );
  }

  public async downloadState(key: string): Promise<any> {
    if (!(await this.ready())) {
      return this.mockStore.get(key) || null;
    }
    const response = await this.s3!.send(
      new GetObjectCommand({
        Bucket: config.bucketName,
        Key: key,
      })
    );

    const streamToString = (stream: Readable): Promise<string> =>
      new Promise((resolve, reject) => {
        const chunks: any[] = [];
        stream.on("data", (chunk) => chunks.push(chunk));
        stream.on("error", reject);
        stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });

    const bodyString = await streamToString(response.Body as Readable);
    return JSON.parse(bodyString);
  }

  public async deleteState(key: string): Promise<void> {
    if (!(await this.ready())) {
      this.mockStore.delete(key);
      return;
    }
    await this.s3!.send(
      new DeleteObjectCommand({
        Bucket: config.bucketName,
        Key: key,
      })
    );
  }
}

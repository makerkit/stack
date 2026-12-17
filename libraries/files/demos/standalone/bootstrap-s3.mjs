import { CreateBucketCommand, PutBucketCorsCommand, S3Client } from "@aws-sdk/client-s3";

const { S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = process.env;
const port = Number(process.env.PORT ?? 4175);
const endpoint = new URL(S3_ENDPOINT);
if (!["127.0.0.1", "localhost"].includes(endpoint.hostname))
  throw new Error("This helper is for disposable local S3 only");
const client = new S3Client({
  region: "auto",
  endpoint: S3_ENDPOINT,
  forcePathStyle: true,
  credentials: { accessKeyId: S3_ACCESS_KEY_ID, secretAccessKey: S3_SECRET_ACCESS_KEY },
});
try {
  await client.send(
    new CreateBucketCommand({
      Bucket: S3_BUCKET,
      CreateBucketConfiguration: { LocationConstraint: "auto" },
    }),
  );
} catch (error) {
  if (error.name !== "BucketAlreadyOwnedByYou") throw error;
}
await client.send(
  new PutBucketCorsCommand({
    Bucket: S3_BUCKET,
    CORSConfiguration: {
      CORSRules: [
        {
          AllowedOrigins: (process.env.S3_ALLOWED_ORIGINS ?? `http://127.0.0.1:${port}`).split(","),
          AllowedMethods: ["PUT"],
          AllowedHeaders: ["*"],
          ExposeHeaders: ["ETag"],
        },
      ],
    },
  }),
);

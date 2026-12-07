/**
 * Where profile pictures live.
 *
 * With S3_BUCKET set, pictures are stored in that (private) S3 bucket under `avatars/<memberId>`
 * and the API streams them to the browser, so the bucket never needs to be public.
 * Without it (local development), they stay in the member_avatars table.
 *
 * AWS credentials come from the standard chain: an EC2 instance role, or
 * AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY in the environment.
 */
import { DeleteObjectCommand, GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { prisma } from "../db.js";

const BUCKET = process.env.S3_BUCKET?.trim() || null;
const PREFIX = (process.env.S3_PREFIX ?? "avatars/").replace(/^\/+/, "");

let client: S3Client | null = null;
const s3 = () => (client ??= new S3Client({ region: process.env.S3_REGION || process.env.AWS_REGION }));

const keyOf = (memberId: string) => `${PREFIX}${memberId}`;

export const usingS3 = () => BUCKET !== null;

export async function saveAvatar(memberId: string, data: Buffer, type: string) {
  if (BUCKET) {
    await s3().send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: keyOf(memberId),
        Body: data,
        ContentType: type,
        CacheControl: "private, max-age=31536000, immutable",
      }),
    );
    await prisma.memberAvatar.deleteMany({ where: { memberId } });
    return;
  }
  await prisma.memberAvatar.upsert({
    where: { memberId },
    create: { memberId, data: new Uint8Array(data), type },
    update: { data: new Uint8Array(data), type },
  });
}

/** The picture's bytes and content type, or null when the member has none. */
export async function loadAvatar(memberId: string): Promise<{ data: Buffer; type: string } | null> {
  if (BUCKET) {
    try {
      const obj = await s3().send(new GetObjectCommand({ Bucket: BUCKET, Key: keyOf(memberId) }));
      if (obj.Body) return { data: Buffer.from(await obj.Body.transformToByteArray()), type: obj.ContentType ?? "image/jpeg" };
    } catch (e) {
      if (!(e instanceof NoSuchKey)) throw e;
    }
    // Not in S3 (yet): fall back to a picture uploaded before S3 was turned on.
  }
  const row = await prisma.memberAvatar.findUnique({ where: { memberId } });
  return row ? { data: Buffer.from(row.data), type: row.type } : null;
}

export async function removeAvatar(memberId: string) {
  if (BUCKET) {
    await s3().send(new DeleteObjectCommand({ Bucket: BUCKET, Key: keyOf(memberId) }));
  }
  // Also clears any copy left in the database from before S3 was turned on.
  await prisma.memberAvatar.deleteMany({ where: { memberId } });
}

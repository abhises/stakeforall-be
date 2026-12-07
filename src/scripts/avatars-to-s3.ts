/**
 * One-off: move profile pictures stored in the database into the S3 bucket.
 * Run once after setting S3_BUCKET (safe to run again; it only moves what is left).
 *   Production:  docker compose exec api node dist/scripts/avatars-to-s3.js
 *   Local:       npx tsx --env-file=.env src/scripts/avatars-to-s3.ts
 */
import { prisma } from "../db.js";
import { saveAvatar, usingS3 } from "../services/imageStore.js";

if (!usingS3()) {
  console.error("S3_BUCKET is not set; nothing to do.");
  process.exit(1);
}

const ids = await prisma.memberAvatar.findMany({ select: { memberId: true } });
let moved = 0;
for (const { memberId } of ids) {
  const row = await prisma.memberAvatar.findUnique({ where: { memberId } });
  if (!row) continue;
  await saveAvatar(memberId, Buffer.from(row.data), row.type); // uploads, then removes the database copy
  moved++;
}
console.log(`Moved ${moved} picture(s) to S3.`);
await prisma.$disconnect();

import "server-only";

import { auth, currentUser } from "@clerk/nextjs/server";
import { db } from "~/server/db";

/**
 * Returns the local User row for the signed-in Clerk user, creating it on
 * first access. Throws if no one is signed in.
 */
export async function getOrCreateUser() {
  const { userId } = await auth();
  if (!userId) throw new Error("Unauthorized");

  const existing = await db.user.findUnique({ where: { id: userId } });
  if (existing) return existing;

  const clerkUser = await currentUser();
  const email = clerkUser?.primaryEmailAddress?.emailAddress;
  if (!email) throw new Error("Clerk user has no email address");

  return db.user.upsert({
    where: { id: userId },
    update: {},
    create: {
      id: userId,
      email,
    },
  });
}

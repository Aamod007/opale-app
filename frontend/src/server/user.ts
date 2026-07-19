import "server-only";

import { auth, currentUser } from "@clerk/nextjs/server";
import { Prisma } from "@prisma/client";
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

  // A row can already exist for this email under a different Clerk user id
  // (Clerk instance/keys changed, or the user was deleted and re-created in
  // Clerk). The email is Clerk-verified, so re-point that row at the new id
  // — keeping credits, uploads, and clips — instead of failing the unique
  // email constraint. Child FKs cascade on update.
  const byEmail = await db.user.findUnique({ where: { email } });
  if (byEmail) {
    return db.user.update({ where: { email }, data: { id: userId } });
  }

  try {
    return await db.user.create({
      data: {
        id: userId,
        email,
      },
    });
  } catch (error) {
    // Two concurrent first-loads can race the create; the loser just reads
    // the row the winner inserted.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      const row = await db.user.findUnique({ where: { id: userId } });
      if (row) return row;
    }
    throw error;
  }
}

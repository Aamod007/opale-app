import "server-only";

import { auth, currentUser } from "@clerk/nextjs/server";
import Stripe from "stripe";
import { env } from "~/env";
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

/**
 * Returns the user's Stripe customer ID, creating the Stripe customer on
 * first use. Kept separate from getOrCreateUser so pages that don't touch
 * payments never require a valid Stripe key.
 */
export async function getOrCreateStripeCustomerId(user: {
  id: string;
  email: string;
  stripeCustomerId: string | null;
}) {
  if (user.stripeCustomerId) return user.stripeCustomerId;

  const stripe = new Stripe(env.STRIPE_SECRET_KEY);
  const customer = await stripe.customers.create({
    email: user.email.toLowerCase(),
    metadata: { userId: user.id },
  });

  const updated = await db.user.update({
    where: { id: user.id },
    data: { stripeCustomerId: customer.id },
  });

  return updated.stripeCustomerId!;
}

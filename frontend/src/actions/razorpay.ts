"use server";

import { createHmac, timingSafeEqual } from "crypto";
import Razorpay from "razorpay";
import { auth } from "@clerk/nextjs/server";
import { Prisma } from "@prisma/client";
import { env } from "~/env";
import { db } from "~/server/db";
import { getOrCreateUser } from "~/server/user";

const razorpay = new Razorpay({
  key_id: env.RAZORPAY_KEY_ID,
  key_secret: env.RAZORPAY_KEY_SECRET,
});

export type PackId = "small" | "medium" | "large";

// Amounts are in paise. Keep in sync with the plans shown on
// /dashboard/billing.
const CREDIT_PACKS: Record<PackId, { amount: number; credits: number }> = {
  small: { amount: 89900, credits: 50 },
  medium: { amount: 219900, credits: 150 },
  large: { amount: 599900, credits: 500 },
};

export async function createRazorpayOrder(packId: PackId) {
  const user = await getOrCreateUser();
  const pack = CREDIT_PACKS[packId];

  if (!pack || pack.amount < 100) {
    throw new Error("Invalid credit pack");
  }

  const order = await razorpay.orders.create({
    amount: pack.amount,
    currency: "INR",
    receipt: `rcpt_${packId}_${Date.now()}`,
    payment_capture: true,
    notes: {
      userId: user.id,
      packId,
      credits: pack.credits,
    },
  });

  return {
    orderId: order.id,
    amount: pack.amount,
    currency: "INR" as const,
    email: user.email,
  };
}

export async function verifyRazorpayPayment(params: {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}): Promise<{ success: boolean; creditsAdded?: number; error?: string }> {
  const { userId } = await auth();
  if (!userId) return { success: false, error: "Unauthorized" };

  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = params;
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return { success: false, error: "Missing payment fields" };
  }

  const expected = createHmac("sha256", env.RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest("hex");

  const valid =
    expected.length === razorpay_signature.length &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(razorpay_signature));

  if (!valid) {
    return { success: false, error: "Invalid payment signature" };
  }

  // Read the pack from the order's server-side notes rather than trusting
  // anything the browser sends.
  const order = await razorpay.orders.fetch(razorpay_order_id);
  const credits = Number(order.notes?.credits);

  if (
    String(order.notes?.userId) !== userId ||
    !Number.isInteger(credits) ||
    credits <= 0
  ) {
    return { success: false, error: "Order does not belong to this user" };
  }

  try {
    await db.$transaction([
      db.razorpayPayment.create({
        data: {
          id: razorpay_payment_id,
          orderId: razorpay_order_id,
          userId,
          credits,
        },
      }),
      db.user.update({
        where: { id: userId },
        data: { credits: { increment: credits } },
      }),
    ]);
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      // This payment was already processed — never credit twice.
      return { success: true, creditsAdded: 0 };
    }
    throw error;
  }

  return { success: true, creditsAdded: credits };
}

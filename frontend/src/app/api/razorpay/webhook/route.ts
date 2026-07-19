import { createHmac, timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import Razorpay from "razorpay";
import { Prisma } from "@prisma/client";
import { env } from "~/env";
import { db } from "~/server/db";

const razorpay = new Razorpay({
  key_id: env.RAZORPAY_KEY_ID,
  key_secret: env.RAZORPAY_KEY_SECRET,
});

interface WebhookPaymentEntity {
  id: string;
  order_id: string;
  status: string;
}

/**
 * Server-side fallback for granting credits: Razorpay calls this on
 * payment.captured, so a user who closes the tab before the client-side
 * verifyRazorpayPayment runs still gets their credits. The RazorpayPayment
 * primary key (payment id) makes crediting idempotent, so this coexists
 * safely with the client-side path regardless of which one runs first.
 *
 * Configure in the Razorpay dashboard: Settings → Webhooks →
 * <BASE_URL>/api/razorpay/webhook, event `payment.captured`, and set the
 * same secret in RAZORPAY_WEBHOOK_SECRET.
 */
export async function POST(request: Request) {
  const webhookSecret = env.RAZORPAY_WEBHOOK_SECRET;
  if (!webhookSecret) {
    // Webhook not configured; client-side verification is the only path.
    return NextResponse.json({ error: "Webhook not configured" }, { status: 501 });
  }

  const body = await request.text();
  const signature = request.headers.get("x-razorpay-signature");
  if (!signature) {
    return NextResponse.json({ error: "Missing signature" }, { status: 400 });
  }

  const expected = createHmac("sha256", webhookSecret)
    .update(body)
    .digest("hex");

  const valid =
    expected.length === signature.length &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(signature));

  if (!valid) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  let event: {
    event?: string;
    payload?: { payment?: { entity?: WebhookPaymentEntity } };
  };
  try {
    event = JSON.parse(body) as typeof event;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (event.event !== "payment.captured") {
    return NextResponse.json({ received: true });
  }

  const payment = event.payload?.payment?.entity;
  if (!payment?.id || !payment.order_id) {
    return NextResponse.json({ error: "Malformed payload" }, { status: 400 });
  }

  // Read the pack from the order's server-side notes — the same source of
  // truth the client-side verification uses.
  const order = await razorpay.orders.fetch(payment.order_id);
  const credits = Number(order.notes?.credits);
  const userId = order.notes?.userId ? String(order.notes.userId) : null;

  if (!userId || !Number.isInteger(credits) || credits <= 0) {
    console.error("razorpay webhook: order missing notes", {
      orderId: payment.order_id,
    });
    return NextResponse.json({ error: "Order missing notes" }, { status: 400 });
  }

  try {
    await db.$transaction([
      db.razorpayPayment.create({
        data: {
          id: payment.id,
          orderId: payment.order_id,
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
      // Already credited (client-side verify or a webhook retry won the race).
      return NextResponse.json({ received: true, alreadyProcessed: true });
    }
    // Non-2xx makes Razorpay retry the webhook later.
    console.error("razorpay webhook: failed to credit", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }

  return NextResponse.json({ received: true, creditsAdded: credits });
}

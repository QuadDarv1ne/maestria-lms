import { NextResponse } from "next/server";
import { getWebPushConfig } from "@/lib/web-push";

export const runtime = "nodejs";

/**
 * GET /api/push/vapid-public-key
 *
 * The VAPID public key is public by design (the browser needs it to
 * subscribe), so the endpoint is unauthenticated. When push is not
 * configured it answers 503 and the client hides the toggle instead of
 * offering a subscription that could never be delivered.
 */
export async function GET() {
  const config = getWebPushConfig();
  if (!config) {
    return NextResponse.json(
      { error: "Web Push is not configured on this server" },
      { status: 503 },
    );
  }

  return NextResponse.json(
    { publicKey: config.publicKey },
    { headers: { "Cache-Control": "public, max-age=3600" } },
  );
}
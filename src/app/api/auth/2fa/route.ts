import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getAuthSession, requireAuth, authErrorResponse } from "@/lib/auth";
import { invalidateJwtUserCache } from "@/lib/jwt-user-cache";
import { z } from "zod";
import { authenticator } from "otplib";
import { rateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import bcrypt from "bcryptjs";
import { handleApiError } from "@/lib/api-errors";
import { log } from "@/lib/logger";

export const runtime = "nodejs";

const checkRateLimit = rateLimit("twoFactor", RATE_LIMITS.twoFactor);

const enable2FASchema = z.object({
  password: z.string({ error: "Введите текущий пароль" }).min(1, "Введите текущий пароль"),
});

const verify2FASchema = z.object({
  code: z.string({ error: "Код должен содержать 6 цифр" }).length(6, "Код должен содержать 6 цифр"),
});

const disable2FASchema = z.object({
  password: z.string({ error: "Введите текущий пароль" }).min(1, "Введите текущий пароль"),
  code: z.string({ error: "Код должен содержать 6 цифр" }).length(6, "Код должен содержать 6 цифр"),
});

function generateSecret(): string {
  // TOTP secrets use Base32 alphabet: A-Z + 2-7 (32 chars = 5 bits each)
  // Use rejection sampling to avoid modulo bias from crypto.getRandomValues
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; // 32 valid chars
  const mask = 0x1F; // 5 bits → values 0-31
  let secret = '';
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  let bytesRead = 0;
  while (secret.length < 32 && bytesRead < randomBytes.length) {
    const byte = randomBytes[bytesRead++];
    const value = byte & mask; // extract lowest 5 bits (0-31)
    if (value < 32) {
      secret += alphabet[value];
    }
  }
  return secret;
}

function generateOtpAuthUrl(secret: string, email: string): string {
  const issuer = encodeURIComponent('Maestria');
  const account = encodeURIComponent(email);
  return `otpauth://totp/${issuer}:${account}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
}

// POST: Generate 2FA secret — store it server-side, return only otpauthUrl
export async function POST(request: NextRequest) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;
  try {
    const session = await getAuthSession();
    if (!requireAuth(session)) return authErrorResponse();

    const body = await request.json();
    const validation = enable2FASchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0]?.message || "Ошибка валидации" },
        { status: 400 }
      );
    }

    const userId = session.user.id;
    const user = await db.user.findUnique({ where: { id: userId } });
    if (!user) {
      return NextResponse.json({ error: "Пользователь не найден" }, { status: 404 });
    }

    if (user.twoFactorEnabled) {
      return NextResponse.json({ error: "2FA уже включена" }, { status: 400 });
    }

    if (!user.passwordHash || !(await bcrypt.compare(body.password, user.passwordHash))) {
      return NextResponse.json({ error: "Неверный пароль" }, { status: 401 });
    }

    const secret = generateSecret();
    const otpauthUrl = generateOtpAuthUrl(secret, user.email || '');

    // Store secret server-side — never return raw secret to client
    await db.user.update({
      where: { id: userId },
      data: { pendingTwoFactorSecret: secret },
    });

    return NextResponse.json({
      message: "Отсканируйте QR-код в приложении-аутентификаторе и введите код для подтверждения",
      otpauthUrl,
    }, { status: 200 });
  } catch (error: unknown) {
    return handleApiError(error, { route: "auth/2fa POST" });
  }
}

// PUT: Verify 2FA setup — read secret from DB, not from request body
export async function PUT(request: NextRequest) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;
  try {
    const session = await getAuthSession();
    if (!requireAuth(session)) return authErrorResponse();

    const body = await request.json();
    const validation = verify2FASchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0]?.message || "Ошибка валидации" },
        { status: 400 }
      );
    }

    const { code } = validation.data;
    const userId = session.user.id;
    const user = await db.user.findUnique({ where: { id: userId } });
    if (!user) {
      return NextResponse.json({ error: "Пользователь не найден" }, { status: 404 });
    }

    if (user.twoFactorEnabled) {
      return NextResponse.json({ error: "2FA уже включена" }, { status: 400 });
    }

    // Read secret from DB — attacker cannot control it
    const storedSecret = user.pendingTwoFactorSecret;
    if (!storedSecret) {
      return NextResponse.json({ error: "Сначала запросите настройку 2FA (POST /api/auth/2fa)" }, { status: 400 });
    }

    let isValid = false;
    try {
      isValid = authenticator.verify({ token: code, secret: storedSecret });
    } catch {
      log.warn("Invalid 2FA token format during verification", { userId });
    }
    if (!isValid) {
      return NextResponse.json({ error: "Неверный код подтверждения" }, { status: 400 });
    }

    // Activate 2FA with server-side secret.
    // The version bump retires tokens minted while the account had only one
    // factor: if one of those was stolen, it must not outlive the hardening.
    await db.user.update({
      where: { id: userId },
      data: {
        twoFactorSecret: storedSecret,
        twoFactorEnabled: true,
        pendingTwoFactorSecret: null,
        sessionVersion: { increment: 1 },
      },
    });
    invalidateJwtUserCache(userId);

    return NextResponse.json(
      {
        message: "Двухфакторная аутентификация успешно включена",
        // Every other session (and this token) is now stale — the client has to
        // sign in again to obtain a token that carries the new version.
        reauthenticationRequired: true,
      },
      { status: 200 },
    );
  } catch (error: unknown) {
    return handleApiError(error, { route: "auth/2fa PUT" });
  }
}

// DELETE: Disable 2FA
export async function DELETE(request: NextRequest) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;
  try {
    const session = await getAuthSession();
    if (!requireAuth(session)) return authErrorResponse();

    const body = await request.json();
    const validation = disable2FASchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0]?.message || "Ошибка валидации" },
        { status: 400 }
      );
    }

    const userId = session.user.id;
    const user = await db.user.findUnique({ where: { id: userId } });
    if (!user) {
      return NextResponse.json({ error: "Пользователь не найден" }, { status: 404 });
    }

    if (!user.twoFactorEnabled) {
      return NextResponse.json({ error: "2FA не включена" }, { status: 400 });
    }

    if (!user.passwordHash || !(await bcrypt.compare(body.password, user.passwordHash))) {
      return NextResponse.json({ error: "Неверный пароль" }, { status: 401 });
    }

    const { code } = validation.data;
    let isValid = false;
    try {
      isValid = authenticator.verify({ token: code, secret: user.twoFactorSecret ?? "" });
    } catch {
      log.warn("Invalid 2FA token format during disable", { userId });
    }
    if (!isValid) {
      return NextResponse.json({ error: "Неверный код подтверждения" }, { status: 400 });
    }

    // Disabling is a security downgrade: sessions opened under the stronger
    // policy must not survive it, so the version is bumped here too.
    await db.user.update({
      where: { id: userId },
      data: {
        twoFactorEnabled: false,
        twoFactorSecret: null,
        sessionVersion: { increment: 1 },
      },
    });
    invalidateJwtUserCache(userId);

    return NextResponse.json(
      {
        message: "Двухфакторная аутентификация отключена",
        reauthenticationRequired: true,
      },
      { status: 200 },
    );
  } catch (error: unknown) {
    return handleApiError(error, { route: "auth/2fa DELETE" });
  }
}

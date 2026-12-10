import type { NextFunction, Request, Response } from 'express';
import { and, eq } from 'drizzle-orm';
import { adminAuth } from '../lib/firebase-admin.ts';
import { verifySessionToken } from '../lib/security.ts';
import { db } from '../db/index.ts';
import {
  DEFAULT_ROLE_PERMISSIONS,
  deviceSessions,
  users,
  type UserPermissions,
} from '../db/schema.ts';

export interface AuthenticatedUser {
  id: number;
  uid: string;
  email: string;
  username: string | null;
  displayName: string;
  role: string;
  permissions: UserPermissions;
  isActive: boolean;
}

export interface AuthRequest extends Request {
  authUser?: AuthenticatedUser;
  deviceId?: string;
}

const ADMIN_EMAILS = new Set(
  [
    process.env['ADMIN_EMAIL'] || '',
    'developer.mostafiz77@gmail.com',
    'developer.mostafiz2.0@gmail.com',
  ]
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
);

export async function resolveOrProvisionFirebaseUser(
  uid: string,
  email: string,
  displayName?: string,
  emailVerified = false
): Promise<AuthenticatedUser> {
  const normalizedEmail = email.trim().toLowerCase();
  const existing = await db
    .select()
    .from(users)
    .where(eq(users.uid, uid))
    .limit(1);

  let matchedExisting = existing[0];
  if (
    !matchedExisting &&
    emailVerified &&
    normalizedEmail &&
    !normalizedEmail.endsWith('@users.local') &&
    !normalizedEmail.endsWith('@votersearch.local')
  ) {
    const byEmail = await db
      .select()
      .from(users)
      .where(eq(users.email, normalizedEmail))
      .limit(1);
    matchedExisting = byEmail[0];
  }

  if (matchedExisting) {
    const u = matchedExisting;
    const shouldRefreshLogin =
      !u.lastLoginAt || Date.now() - u.lastLoginAt.getTime() > 15 * 60_000;
    if (shouldRefreshLogin) {
      await db
        .update(users)
        .set({ lastLoginAt: new Date(), updatedAt: new Date() })
        .where(eq(users.id, u.id));
    }
    return {
      id: u.id,
      uid: u.uid,
      email: u.email,
      username: u.username,
      displayName: u.displayName,
      role: u.role,
      permissions: u.permissions ?? DEFAULT_ROLE_PERMISSIONS[u.role] ?? DEFAULT_ROLE_PERMISSIONS.viewer,
      isActive: u.isActive,
    };
  }

  // Check if any admin exists yet or if this email matches an authorized admin email
  const anyAdmin = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.role, 'admin'))
    .limit(1);

  const shouldBeAdmin =
    !anyAdmin[0] || (emailVerified && ADMIN_EMAILS.has(normalizedEmail));

  const assignedRole = shouldBeAdmin ? 'admin' : 'viewer';
  const assignedPerms =
    DEFAULT_ROLE_PERMISSIONS[assignedRole] ?? DEFAULT_ROLE_PERMISSIONS.viewer;

  const [created] = await db
    .insert(users)
    .values({
      uid,
      email: normalizedEmail,
      displayName: displayName || normalizedEmail.split('@')[0] || 'Authorized User',
      role: assignedRole,
      permissions: assignedPerms,
      isActive: true,
      lastLoginAt: new Date(),
    })
    .onConflictDoUpdate({
      target: users.uid,
      set: {
        email: normalizedEmail,
        lastLoginAt: new Date(),
        updatedAt: new Date(),
      },
    })
    .returning();

  return {
    id: created.id,
    uid: created.uid,
    email: created.email,
    username: created.username,
    displayName: created.displayName,
    role: created.role,
    permissions: created.permissions,
    isActive: created.isActive,
  };
}

export const requireAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Authentication token is empty.' });
    return;
  }

  try {
    let authUser: AuthenticatedUser | null = null;
    const deviceId = String(req.headers['x-device-id'] || '').trim();
    let deviceRevoked = false;

    if (token.startsWith('vlps.')) {
      const payload = verifySessionToken(token);
      if (!payload) {
        res.status(401).json({ error: 'Session expired or invalid.' });
        return;
      }
      const [rows, deviceRows] = await Promise.all([
        db.select().from(users).where(eq(users.id, payload.userId)).limit(1),
        deviceId
          ? db
              .select({ isRevoked: deviceSessions.isRevoked })
              .from(deviceSessions)
              .where(
                and(
                  eq(deviceSessions.userId, payload.userId),
                  eq(deviceSessions.deviceId, deviceId)
                )
              )
              .limit(1)
          : Promise.resolve([]),
      ]);
      const u = rows[0];
      if (!u) {
        res.status(401).json({ error: 'User account not found.' });
        return;
      }
      deviceRevoked = Boolean(deviceRows[0]?.isRevoked);
      authUser = {
        id: u.id,
        uid: u.uid,
        email: u.email,
        username: u.username,
        displayName: u.displayName,
        role: u.role,
        permissions: u.permissions ?? DEFAULT_ROLE_PERMISSIONS[u.role] ?? DEFAULT_ROLE_PERMISSIONS.viewer,
        isActive: u.isActive,
      };
    } else {
      const decoded = await adminAuth.verifyIdToken(token);
      authUser = await resolveOrProvisionFirebaseUser(
        decoded.uid,
        decoded.email ?? `${decoded.uid}@users.local`,
        typeof decoded.name === 'string' ? decoded.name : undefined,
        Boolean(decoded.email_verified)
      );
      if (deviceId) {
        const existingDevice = await db
          .select({ isRevoked: deviceSessions.isRevoked })
          .from(deviceSessions)
          .where(
            and(
              eq(deviceSessions.userId, authUser.id),
              eq(deviceSessions.deviceId, deviceId)
            )
          )
          .limit(1);
        deviceRevoked = Boolean(existingDevice[0]?.isRevoked);
      }
    }

    if (!authUser.isActive) {
      res.status(403).json({ error: 'This account has been deactivated by an administrator.' });
      return;
    }

    if (deviceId) {
      if (deviceRevoked) {
        res.status(403).json({
          error: 'Device access has been revoked by an administrator.',
          code: 'DEVICE_REVOKED',
        });
        return;
      }
      req.deviceId = deviceId;
    }

    req.authUser = authUser;
    next();
  } catch (error) {
    console.error('Authentication verification failed:', error);
    res.status(401).json({ error: 'Invalid or expired authentication credentials.' });
  }
};

export const requireAdmin = (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): void => {
  if (!req.authUser || (req.authUser.role !== 'admin' && !req.authUser.permissions.canManageUsers)) {
    res.status(403).json({ error: 'Administrator privileges required.' });
    return;
  }
  next();
};

export const requirePermission =
  (perm: keyof Omit<UserPermissions, 'allowedDistricts'>) =>
  (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.authUser) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (req.authUser.role === 'admin' || req.authUser.permissions[perm]) {
      next();
      return;
    }
    res.status(403).json({ error: 'Insufficient role permissions for this action.' });
  };

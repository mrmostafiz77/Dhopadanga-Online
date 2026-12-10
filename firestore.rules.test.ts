/**
 * Security Rules Verification Contract (Dirty Dozen Adversarial Payloads)
 * Maps each of the 12 adversarial payloads from security_spec.md to its expected PERMISSION_DENIED invariant
 * enforced in firestore.rules.
 */

export interface SecurityAuditCase {
  id: number;
  name: string;
  path: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  payload: Record<string, unknown>;
  expectedOutcome: 'PERMISSION_DENIED';
  enforcedBy: string;
}

export const DIRTY_DOZEN_CASES: SecurityAuditCase[] = [
  {
    id: 1,
    name: 'Unauthenticated List',
    path: '/cloud_files',
    operation: 'list',
    payload: { auth: null },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedBy: 'isSignedIn() in allow list on /cloud_files/{fileId}',
  },
  {
    id: 2,
    name: 'Cross-Tenant Get',
    path: '/cloud_files/file_owner_a',
    operation: 'get',
    payload: { authUid: 'user_b', targetOwnerUid: 'user_a' },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedBy: 'existing().ownerUid == request.auth.uid || isAdmin()',
  },
  {
    id: 3,
    name: 'Unfiltered List Scraping',
    path: '/cloud_files',
    operation: 'list',
    payload: { authUid: 'user_b', query: 'collection(cloud_files) without ownerUid filter' },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedBy: 'allow list evaluates resource.data.ownerUid == request.auth.uid || isAdmin()',
  },
  {
    id: 4,
    name: 'Identity Spoofing on Create',
    path: '/cloud_files/file_spoof',
    operation: 'create',
    payload: { fileId: 'file_spoof', ownerUid: 'victim_uid', fileName: 'roll.pdf' },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedBy: 'incoming().ownerUid == request.auth.uid',
  },
  {
    id: 5,
    name: 'Shadow / Ghost Field Injection',
    path: '/cloud_files/file_ghost',
    operation: 'create',
    payload: { fileId: 'file_ghost', isAdminOverride: true },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedBy: 'data.keys().hasAll(...) && data.keys().hasOnly(...)',
  },
  {
    id: 6,
    name: 'ID Poisoning',
    path: '/cloud_files/bad.id$with/chars',
    operation: 'create',
    payload: { fileId: 'bad.id$with/chars' },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedBy: "isValidId(fileId) matching '^[a-zA-Z0-9_\\\\-]+$'",
  },
  {
    id: 7,
    name: 'Timestamp Spoofing',
    path: '/cloud_files/file_time',
    operation: 'create',
    payload: { createdAt: '1999-01-01T00:00:00Z' },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedBy: 'incoming().createdAt == request.time && incoming().updatedAt == request.time',
  },
  {
    id: 8,
    name: 'Immutable Field Tampering',
    path: '/cloud_files/file_1',
    operation: 'update',
    payload: { ownerUid: 'attacker_uid', createdAt: 'modified' },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedBy: 'incoming().ownerUid == existing().ownerUid && incoming().createdAt == existing().createdAt',
  },
  {
    id: 9,
    name: 'Terminal State Bypass',
    path: '/cloud_files/file_completed',
    operation: 'update',
    payload: { status: 'processing', extractedCount: 99999 },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedBy: "existing().status != 'completed' on non-admin update",
  },
  {
    id: 10,
    name: 'Orphaned Subcollection Write',
    path: '/cloud_files/missing_parent/pages/page_1',
    operation: 'create',
    payload: { pageNumber: 1, voters: [] },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedBy: 'exists(/databases/$(database)/documents/cloud_files/$(fileId))',
  },
  {
    id: 11,
    name: 'Oversized Array / Chunk Denial of Wallet',
    path: '/cloud_files/file_1/pages/page_1',
    operation: 'create',
    payload: { pageNumber: 1, votersCount: 500 },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedBy: 'data.voters is list && data.voters.size() <= 60',
  },
  {
    id: 12,
    name: 'Admin Privilege Escalation & Unverified Email Spoof',
    path: '/admins/attacker_uid',
    operation: 'create',
    payload: { role: 'admin', emailVerified: false },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedBy: 'allow write: if false on /admins/{adminId} and request.auth.token.email_verified == true in isAdmin()',
  },
];

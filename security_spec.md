# Security Specification — Cloud File & OCR Voter Sync

## 1. Data Invariants
1. **Default Deny**: All unspecified paths are denied by `match /{document=**} { allow read, write: if false; }`.
2. **Verified Auth & Ownership**: Only email-verified authenticated users may create cloud files, and `ownerUid` on create MUST match `request.auth.uid` and remain immutable on update.
3. **Master Gate & Orphan Prevention**: Subcollection documents under `/cloud_files/{fileId}/chunks/{chunkId}` and `/cloud_files/{fileId}/pages/{pageId}` verify existence and ownership (`ownerUid == request.auth.uid || isAdmin()`) on the parent `/cloud_files/{fileId}` document.
4. **Strict Keys & Schema Bounds**: Every document enforces `keys().hasAll(...) && keys().hasOnly(...)`, regex-guarded IDs (`^[a-zA-Z0-9_\-]+$`, max 128), string `.size()` limits, bounded integer ranges, and bounded `voters` list (`size() <= 60`).
5. **Temporal Integrity & Terminal State Lock**: `createdAt` and `updatedAt` must equal `request.time`; `createdAt` is immutable. Non-admin updates on a `completed` cloud file are rejected.
6. **Secure List Queries**: `allow list` on `/cloud_files`, `chunks`, and `pages` requires `resource.data.ownerUid == request.auth.uid || isAdmin()` and never delegates filtering solely to the client.

## 2. The "Dirty Dozen" Adversarial Payloads (Must Return PERMISSION_DENIED)
1. **Unauthenticated List**: Listing `/cloud_files` with `auth == null`.
2. **Cross-Tenant Read**: User B (`uid_b`) attempting `get` on User A's `/cloud_files/{fileId}` (not admin).
3. **Unfiltered List Scraping**: Non-admin User B attempting `list` on `/cloud_files` without `where('ownerUid', '==', 'uid_b')`.
4. **Identity Spoofing on Create**: User B creating `/cloud_files/file_1` with `ownerUid: "uid_a"`.
5. **Shadow / Ghost Field Injection**: Creating `/cloud_files/file_1` with an extra key `isVerified: true`.
6. **ID Poisoning**: Creating `/cloud_files/invalid$id..with..dots` or 200-char document ID.
7. **Timestamp Spoofing**: Creating `/cloud_files/file_1` with client-supplied `createdAt` instead of `request.time`.
8. **Immutable Field Tampering**: Updating `ownerUid` or `createdAt` on an existing `/cloud_files/{fileId}`.
9. **Terminal State Bypass**: Non-admin updating `extractedCount` after `status` reached `'completed'`.
10. **Orphaned Subcollection Write**: Creating `/cloud_files/nonexistent_parent/pages/page_1` when parent does not exist.
11. **Oversized Array / Denial of Wallet**: Creating `/cloud_files/{fileId}/pages/page_1` with `voters.length > 60` or `chunk.data.length > 800000`.
12. **Privilege Escalation**: Any user attempting to write `/admins/{uid}` or spoof `email_verified: false` with admin email.

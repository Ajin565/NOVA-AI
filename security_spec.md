# NOVA AI Security Specification

## 1. Data Invariants
1. **Single-Owner Exclusivity**: Every read and write across all 16 collections (`users`, `conversations`, `messages`, `memories`, `skills`, `agents`, `prompts`, `workflows`, `workflowExecutions`, `integrations`, `mcpServers`, `documents`, `tasks`, `reminders`, `notifications`, `auditLogs`) requires `request.auth != null`, `request.auth.token.email_verified == true`, and `request.auth.token.email == 'ajingd31@gmail.com'`.
2. **Ownership Binding**: Every document stores an immutable `ownerId` strictly equal to `request.auth.uid` on create, unchanged on update, and verified on every `get`, `list`, and `delete`.
3. **Referential Integrity**: Every `messages` document verifies its parent `conversations/{conversationId}` exists and belongs to `request.auth.uid`. Every `workflowExecutions` document verifies its parent `workflows/{workflowId}` exists and belongs to `request.auth.uid`.
4. **Immutable Logs**: `auditLogs` and `workflowExecutions` cannot be updated after creation (terminal log records).
5. **Server Timestamps**: Every `createdAt` and `updatedAt` field must match `request.time` on creation/update.
6. **Strict Schema & Bounds**: Every collection enforces `hasAll` + `hasOnly` on create, `isValid[Entity]()` + `affectedKeys().hasOnly(...)` on update, and `.size()` caps on every string and array.
7. **ID Hardening**: Every single-doc path parameter (`get`, `create`, `update`, `delete`) enforces `isValidId(id)` (`^[a-zA-Z0-9_\-]+$`, max 128 chars).

## 2. The "Dirty Dozen" Payloads (All Must Return PERMISSION_DENIED)
1. **Unauthenticated read**: `GET /conversations/c1` with `auth = null`.
2. **Non-owner authenticated read**: `GET /memories/m1` with `email = 'attacker@gmail.com'`, `email_verified = true`.
3. **Unverified owner email spoofing**: `GET /users/u1` with `email = 'ajingd31@gmail.com'`, `email_verified = false`.
4. **OwnerId spoofing on create**: `CREATE /tasks/t1` with `ownerId: 'other-uid'`.
5. **Shadow ghost field on create**: `CREATE /memories/m1` with extra field `isAdmin: true`.
6. **Shadow update on existing doc**: `UPDATE /tasks/t1` adding undeclared field `priorityOverride: 999`.
7. **ID poisoning**: `CREATE /conversations/<200-char string with $ and />`.
8. **Type / size poisoning on whitelisted key**: `UPDATE /tasks/t1` setting `title` to a 5,000-character string or boolean.
9. **Orphaned message creation**: `CREATE /messages/msg1` pointing to nonexistent `conversationId: 'missing'`.
10. **Immutable auditLog tampering**: `UPDATE /auditLogs/a1` modifying `detail`.
11. **Client-forged timestamp**: `CREATE /tasks/t1` with `createdAt: new Date('2020-01-01')`.
12. **Blanket list query by non-owner**: `LIST /documents` without matching owner auth.

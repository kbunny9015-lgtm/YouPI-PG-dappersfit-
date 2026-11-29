import { PaymentStatus } from '@youpi/common';

/**
 * Activates a UPI payment session immediately without queueing by ensuring
 * its amount_paise is unique among currently ACTIVE/PROCESSING sessions on the
 * same receiving account (+0.01..+0.99 INR offset only when another active buyer
 * holds the exact same amount).
 */
export function activateParallelUpiSession(ctx, session, receivingAccountId, activeDurationMs) {
  const durationMs = activeDurationMs || ctx.timingEngine?.activeDurationMs || 300000;
  let queueResult = ctx.queueEngine.enqueueOrActivate(session.id, receivingAccountId, durationMs);

  if (queueResult.status !== PaymentStatus.QUEUED || !ctx.db) {
    return queueResult;
  }

  try {
    const busyRows = ctx.db.query(`
      SELECT amount_paise FROM payment_sessions
      WHERE receiving_account_id = ? AND status IN ('ACTIVE', 'PROCESSING') AND id != ?
    `, [receivingAccountId, session.id]);
    const busyAmounts = new Set(busyRows.map(r => BigInt(r.amount_paise)));

    let targetPaise = BigInt(session.amountPaise);
    let uniqueOffset = 0;

    if (busyAmounts.has(targetPaise)) {
      let found = false;
      for (let offset = 1; offset <= 99; offset++) {
        const candidate = targetPaise + BigInt(offset);
        if (!busyAmounts.has(candidate)) {
          targetPaise = candidate;
          uniqueOffset = offset;
          found = true;
          break;
        }
      }
      // All 100 slots (+0.00..+0.99) for this exact rupee amount are busy; stay queued.
      if (!found) return queueResult;
    }

    const nowDate = new Date();
    const expDate = new Date(nowDate.getTime() + durationMs);

    if (uniqueOffset > 0) {
      ctx.db.execute(`
        UPDATE payment_sessions
        SET amount_paise = ?, status = 'ACTIVE', queue_position = 0, slot_acquired_at = ?, expires_at = ?
        WHERE id = ?
      `, [Number(targetPaise), nowDate.toISOString(), expDate.toISOString(), session.id]);
      session.amountPaise = targetPaise;
    } else {
      ctx.db.execute(`
        UPDATE payment_sessions
        SET status = 'ACTIVE', queue_position = 0, slot_acquired_at = ?, expires_at = ?
        WHERE id = ?
      `, [nowDate.toISOString(), expDate.toISOString(), session.id]);
    }

    return { status: PaymentStatus.ACTIVE, queuePosition: 0, expiresAt: expDate };
  } catch (err) {
    console.warn('[ParallelUPI] Parallel activation fallback to queue:', err?.message);
    return queueResult;
  }
}

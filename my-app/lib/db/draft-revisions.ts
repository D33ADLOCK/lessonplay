import "server-only";

import { and, desc, eq, sql } from "drizzle-orm";

import db, { type Database } from "./connection";
import { draft_revisions, type NewDraftRevisionRow } from "./schema";

function requireDb(): Database {
  if (!db) {
    throw new Error("POSTGRES_URL is not configured");
  }

  return db;
}

/**
 * Draft revisions are append-only. Callers never update a row: they insert a
 * new one that points at the revision they believed was current.
 */
export async function insertDraftRevision(row: NewDraftRevisionRow) {
  const [inserted] = await requireDb()
    .insert(draft_revisions)
    .values(row)
    .returning();

  return inserted;
}

export async function getDraftRevisionRow({ revisionId }: { revisionId: string }) {
  const [row] = await requireDb()
    .select()
    .from(draft_revisions)
    .where(eq(draft_revisions.id, revisionId));

  return row;
}

/**
 * The head of a chat's revision chain: the one revision nothing else replaced.
 * Because (chat_id, previous_revision_id) is unique, the chain can never fork,
 * so this always identifies at most one row.
 */
export async function getLatestDraftRevisionRow({ chatId }: { chatId: string }) {
  const [row] = await requireDb()
    .select()
    .from(draft_revisions)
    .where(
      and(
        eq(draft_revisions.chat_id, chatId),
        sql`not exists (
          select 1
          from ${draft_revisions} as successor
          where successor.chat_id = ${chatId}
            and successor.previous_revision_id = ${draft_revisions.id}
        )`,
      ),
    )
    .orderBy(desc(draft_revisions.created_at))
    .limit(1);

  return row;
}

import { sql, type InferInsertModel, type InferSelectModel } from "drizzle-orm";
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

export const chats = pgTable(
  "chats",
  {
    id: uuid("id").primaryKey().notNull().defaultRandom(),
    clerk_user_id: varchar("clerk_user_id", { length: 255 }).notNull(),
    title: varchar("title", { length: 255 }),
    latest_html: text("latest_html"),
    demo_url: text("demo_url"),
    source_snapshot_id: text("source_snapshot_id"),
    source_manifest_key: text("source_manifest_key"),
    source_manifest_url: text("source_manifest_url"),
    created_at: timestamp("created_at").notNull().defaultNow(),
    updated_at: timestamp("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    clerkUserIdIdx: index("chats_clerk_user_id_idx").on(table.clerk_user_id),
    updatedAtIdx: index("chats_updated_at_idx").on(table.updated_at),
  }),
);

export type Chat = InferSelectModel<typeof chats>;
export type NewChat = InferInsertModel<typeof chats>;

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().notNull().defaultRandom(),
    chat_id: uuid("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    role: varchar("role", { length: 32 }).notNull(),
    content: jsonb("content").notNull(),
    created_at: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    chatIdIdx: index("messages_chat_id_idx").on(table.chat_id),
    createdAtIdx: index("messages_created_at_idx").on(table.created_at),
  }),
);

export type Message = InferSelectModel<typeof messages>;
export type NewMessage = InferInsertModel<typeof messages>;

export const game_versions = pgTable(
  "game_versions",
  {
    id: uuid("id").primaryKey().notNull().defaultRandom(),
    chat_id: uuid("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    title: varchar("title", { length: 255 }).notNull(),
    html: text("html").notNull(),
    demo_url: text("demo_url"),
    source_snapshot_id: text("source_snapshot_id"),
    source_manifest_key: text("source_manifest_key"),
    source_manifest_url: text("source_manifest_url"),
    created_at: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    chatIdIdx: index("game_versions_chat_id_idx").on(table.chat_id),
    createdAtIdx: index("game_versions_created_at_idx").on(table.created_at),
  }),
);

export type GameVersion = InferSelectModel<typeof game_versions>;
export type NewGameVersion = InferInsertModel<typeof game_versions>;

/**
 * Immutable draft revisions: one row per complete file set the agent wrote for
 * a chat. Rows are append-only — a later write inserts a new row pointing at
 * the one it replaced, so the previous state stays recoverable.
 *
 * `previous_revision_id` doubles as the concurrency control: two writers that
 * both believed the same revision was current would have to insert the same
 * (chat_id, previous_revision_id) pair, which the unique indexes below refuse.
 * The loser gets a conflict error instead of silently overwriting the winner.
 */
export const draft_revisions = pgTable(
  "draft_revisions",
  {
    id: uuid("id").primaryKey().notNull().defaultRandom(),
    chat_id: uuid("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    previous_revision_id: uuid("previous_revision_id"),
    project_kind: varchar("project_kind", { length: 32 }).notNull(),
    manifest: jsonb("manifest").notNull(),
    content_hash: varchar("content_hash", { length: 64 }).notNull(),
    files: jsonb("files").notNull(),
    created_at: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    chatIdIdx: index("draft_revisions_chat_id_idx").on(table.chat_id),
    createdAtIdx: index("draft_revisions_created_at_idx").on(table.created_at),
    // One successor per revision...
    chatPreviousUnique: uniqueIndex("draft_revisions_chat_previous_uq")
      .on(table.chat_id, table.previous_revision_id)
      .where(sql`${table.previous_revision_id} is not null`),
    // ...and exactly one root revision per chat, which the index above cannot
    // cover because SQL treats NULLs as distinct.
    chatRootUnique: uniqueIndex("draft_revisions_chat_root_uq")
      .on(table.chat_id)
      .where(sql`${table.previous_revision_id} is null`),
  }),
);

export type DraftRevisionRow = InferSelectModel<typeof draft_revisions>;
export type NewDraftRevisionRow = InferInsertModel<typeof draft_revisions>;

export const attachments = pgTable("attachments", {
  id: uuid("id").primaryKey().notNull().defaultRandom(),
  clerk_user_id: varchar("clerk_user_id", { length: 255 }).notNull(),
  chat_id: uuid("chat_id").references(() => chats.id, { onDelete: "cascade" }),

  object_key: text("object_key").notNull(),
  original_name: text("original_name").notNull(),
  content_type: varchar("content_type", { length: 255 }).notNull(),
  size_bytes: integer("size_bytes").notNull(),

  status: varchar("status", { length: 32 }).notNull().default("pending"),

  created_at: timestamp("created_at").notNull().defaultNow(),
  updated_at: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export type Attachment = InferSelectModel<typeof attachments>;
export type NewAttachment = InferInsertModel<typeof attachments>;

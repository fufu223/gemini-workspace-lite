import { transaction, type SqliteDatabase } from "./sqlite.js";

/**
 * Idempotent OAuth-only schema setup.
 * Intentionally tolerates pre-existing `devspace_schema_migrations` rows written
 * by older DevSpace or Synrex builds so existing OAuth grants survive seamlessly.
 */
export function migrateDatabase(sqlite: SqliteDatabase): void {
  transaction(sqlite, () => {
    sqlite.exec(`
      create table if not exists devspace_schema_migrations (
        version integer primary key,
        name text not null,
        applied_at text not null
      );

      create table if not exists oauth_clients (
        client_id text primary key,
        client_json text not null,
        issued_at integer not null
      );

      create index if not exists oauth_clients_issued_at_idx
        on oauth_clients(issued_at desc);

      create table if not exists oauth_access_tokens (
        token_hash text primary key,
        client_id text not null,
        scopes_json text not null,
        expires_at integer not null,
        resource text,
        foreign key (client_id) references oauth_clients(client_id) on delete cascade
      );

      create index if not exists oauth_access_tokens_client_id_idx
        on oauth_access_tokens(client_id);

      create index if not exists oauth_access_tokens_expires_at_idx
        on oauth_access_tokens(expires_at);

      create table if not exists oauth_refresh_tokens (
        token_hash text primary key,
        client_id text not null,
        scopes_json text not null,
        expires_at integer not null,
        resource text,
        foreign key (client_id) references oauth_clients(client_id) on delete cascade
      );

      create index if not exists oauth_refresh_tokens_client_id_idx
        on oauth_refresh_tokens(client_id);

      create index if not exists oauth_refresh_tokens_expires_at_idx
        on oauth_refresh_tokens(expires_at);

      create table if not exists mcp_activity_calls (
        id integer primary key autoincrement,
        created_at text not null,
        mcp_session_id text not null,
        tool text not null,
        args_json text not null,
        output_preview text not null,
        duration_ms integer not null,
        is_error integer not null default 0,
        client_id text,
        call_id text,
        parent_call_id text,
        intent text,
        meta_json text,
        thread_id text,
        user_prompt text
      );

      create index if not exists mcp_activity_calls_session_idx
        on mcp_activity_calls(mcp_session_id, id desc);

      create table if not exists lite_threads (
        id text primary key,
        client_id text not null,
        title text not null default '',
        topic_key text,
        web_chat_id text,
        status text not null default 'active',
        created_at text not null,
        updated_at text not null
      );

      create index if not exists lite_threads_client_status_idx
        on lite_threads(client_id, status, updated_at desc);

      create table if not exists lite_mirror_turns (
        id integer primary key autoincrement,
        thread_id text not null,
        web_chat_id text not null,
        turn_index integer not null,
        user_text text not null default '',
        thoughts_text text not null default '',
        assistant_text text not null default '',
        streaming integer not null default 0,
        started_at text not null,
        updated_at text not null,
        unique(web_chat_id, turn_index)
      );

      create index if not exists lite_mirror_turns_thread_idx
        on lite_mirror_turns(thread_id, turn_index asc);

      create table if not exists lite_tasks (
        id integer primary key autoincrement,
        title text not null,
        summary text not null,
        next_steps_json text not null,
        decisions_json text not null,
        open_questions_json text not null,
        todos_json text not null,
        status text not null,
        archived integer not null default 0,
        updated_at text not null
      );

      create table if not exists lite_jobs (
        id text primary key,
        command text not null,
        tool_summary text not null,
        status text not null,
        exit_code integer,
        started_at text not null,
        ended_at text,
        log_path text not null,
        output_tail text not null
      );

      create table if not exists lite_meta (
        key text primary key,
        value_json text not null
      );
    `);

    const activityColumns = sqlite
      .prepare("pragma table_info(mcp_activity_calls)")
      .all() as Array<{ name?: string }>;
    const existingActivityColumns = new Set(activityColumns.map((col) => col.name));
    if (!existingActivityColumns.has("client_id")) {
      sqlite.exec("alter table mcp_activity_calls add column client_id text");
    }
    if (!existingActivityColumns.has("call_id")) {
      sqlite.exec("alter table mcp_activity_calls add column call_id text");
    }
    if (!existingActivityColumns.has("parent_call_id")) {
      sqlite.exec("alter table mcp_activity_calls add column parent_call_id text");
    }
    if (!existingActivityColumns.has("intent")) {
      sqlite.exec("alter table mcp_activity_calls add column intent text");
    }
    if (!existingActivityColumns.has("meta_json")) {
      sqlite.exec("alter table mcp_activity_calls add column meta_json text");
    }
    if (!existingActivityColumns.has("thread_id")) {
      sqlite.exec("alter table mcp_activity_calls add column thread_id text");
    }
    if (!existingActivityColumns.has("user_prompt")) {
      sqlite.exec("alter table mcp_activity_calls add column user_prompt text");
    }
    sqlite.exec(
      "create index if not exists mcp_activity_calls_call_id_idx on mcp_activity_calls(call_id)",
    );
    sqlite.exec(
      "create index if not exists mcp_activity_calls_thread_id_idx on mcp_activity_calls(thread_id, id desc)",
    );

    const threadColumns = sqlite
      .prepare("pragma table_info(lite_threads)")
      .all() as Array<{ name?: string }>;
    const existingThreadColumns = new Set(threadColumns.map((col) => col.name));
    if (!existingThreadColumns.has("topic_key")) {
      sqlite.exec("alter table lite_threads add column topic_key text");
    }
    if (!existingThreadColumns.has("web_chat_id")) {
      sqlite.exec("alter table lite_threads add column web_chat_id text");
    }
    if (!existingThreadColumns.has("kind")) {
      sqlite.exec("alter table lite_threads add column kind text not null default 'main'");
    }
    if (!existingThreadColumns.has("parent_thread_id")) {
      sqlite.exec("alter table lite_threads add column parent_thread_id text");
    }
    if (!existingThreadColumns.has("agent_role")) {
      sqlite.exec("alter table lite_threads add column agent_role text");
    }
    sqlite.exec(
      "create index if not exists lite_threads_client_topic_idx on lite_threads(client_id, status, topic_key)",
    );
    sqlite.exec(
      "create index if not exists lite_threads_web_chat_idx on lite_threads(web_chat_id)",
    );
    sqlite.exec(
      "create index if not exists lite_threads_parent_idx on lite_threads(parent_thread_id, updated_at desc)",
    );

    const hasOAuthMigration = sqlite
      .prepare("select 1 from devspace_schema_migrations where version = 2")
      .get();

    if (!hasOAuthMigration) {
      sqlite
        .prepare("insert into devspace_schema_migrations (version, name, applied_at) values (?, ?, ?)")
        .run(2, "oauth-state", new Date().toISOString());
    }
  }, "immediate");
}

export async function ensureCashSchema(sql) {
  await sql.transaction([
    sql`SELECT pg_advisory_xact_lock(74190071)`,
    sql`CREATE TABLE IF NOT EXISTS cash_plan_inputs (kind text NOT NULL, id text NOT NULL, payload jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(kind,id))`,
    sql`CREATE TABLE IF NOT EXISTS cash_plan_snapshots (day date NOT NULL, version text NOT NULL, at timestamptz NOT NULL DEFAULT now(), payload jsonb NOT NULL, PRIMARY KEY(day,version))`,
    sql`ALTER TABLE cash_plan_inputs ENABLE ROW LEVEL SECURITY`,
    sql`ALTER TABLE cash_plan_inputs FORCE ROW LEVEL SECURITY`,
    sql`REVOKE ALL ON cash_plan_inputs FROM PUBLIC`,
    sql`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname=current_schema() AND tablename='cash_plan_inputs' AND policyname='cash_owner') THEN CREATE POLICY cash_owner ON cash_plan_inputs USING (current_setting('app.cash_access',true)='owner'); END IF; END $$`,
    sql`ALTER TABLE cash_plan_snapshots ENABLE ROW LEVEL SECURITY`,
    sql`ALTER TABLE cash_plan_snapshots FORCE ROW LEVEL SECURITY`,
    sql`REVOKE ALL ON cash_plan_snapshots FROM PUBLIC`,
    sql`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname=current_schema() AND tablename='cash_plan_snapshots' AND policyname='cash_owner') THEN CREATE POLICY cash_owner ON cash_plan_snapshots USING (current_setting('app.cash_access',true)='owner'); END IF; END $$`,
  ]);
}

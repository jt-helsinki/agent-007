-- The database itself enforces a single owner: a constant expression index allows at most one row in "user",
-- so even two concurrent first-run setups cannot both succeed (decision #75).
CREATE UNIQUE INDEX "user_single_owner" ON "user" ((true));

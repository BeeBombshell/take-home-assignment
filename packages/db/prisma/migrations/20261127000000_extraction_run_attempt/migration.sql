CREATE UNIQUE INDEX "extraction_runs_version_id_attempt_key" ON "extraction_runs"("version_id", "attempt");
DROP INDEX "extraction_runs_version_id_idx";

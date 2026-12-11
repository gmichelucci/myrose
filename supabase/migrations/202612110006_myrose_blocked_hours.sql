-- Suporte a bloqueio por faixa de horário (além de dia inteiro) na agenda MyRose
-- start_time/end_time NULL = dia inteiro bloqueado; preenchidos = faixa de horário bloqueada.

ALTER TABLE public.mr_blocked_days
  DROP CONSTRAINT IF EXISTS mr_blocked_days_studio_id_blocked_date_key;

ALTER TABLE public.mr_blocked_days
  ADD COLUMN IF NOT EXISTS start_time time,
  ADD COLUMN IF NOT EXISTS end_time time;

ALTER TABLE public.mr_blocked_days
  DROP CONSTRAINT IF EXISTS chk_mr_blocked_days_time_range;

ALTER TABLE public.mr_blocked_days
  ADD CONSTRAINT chk_mr_blocked_days_time_range
  CHECK (
    (start_time IS NULL AND end_time IS NULL)
    OR (start_time IS NOT NULL AND end_time IS NOT NULL AND end_time > start_time)
  );

CREATE INDEX IF NOT EXISTS idx_pub_mr_blocked_days_studio_date
  ON public.mr_blocked_days (studio_id, blocked_date);

CREATE UNIQUE INDEX IF NOT EXISTS uq_pub_mr_blocked_days_full_day
  ON public.mr_blocked_days (studio_id, blocked_date)
  WHERE start_time IS NULL AND end_time IS NULL;

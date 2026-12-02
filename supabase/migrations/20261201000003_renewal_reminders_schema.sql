-- Migración: Recordatorios preventivos de renovación para suscripciones pagas activas (-2 días y -1 día)
-- Complementa la secuencia Trial con retención recurrente mensual/anual e integración Dogfooding.

ALTER TABLE merchants
    ADD COLUMN IF NOT EXISTS renewal_day2_sent_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS renewal_day1_sent_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_merchants_active_renewal_status
    ON merchants (subscription_status, subscription_ends_at)
    WHERE subscription_status = 'ACTIVE';

NOTIFY pgrst, 'reload schema';

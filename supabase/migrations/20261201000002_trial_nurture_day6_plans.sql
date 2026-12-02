-- Migración: Agrega seguimiento de Día 6 (Planes) en secuencia Trial WhatsApp
-- Completa la secuencia: Día 1 (Bienvenida) -> Día 5 (Recordatorio) -> Día 6 (Planes) -> Día 7 (Cierre)

ALTER TABLE merchants
    ADD COLUMN IF NOT EXISTS trial_day6_sent_at TIMESTAMPTZ;

NOTIFY pgrst, 'reload schema';

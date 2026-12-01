-- ==============================================================================
-- Migration: 20261201000001_superadmin_finance_accounting.sql
-- Description: Módulo Administrativo & Contable exclusivo para Super-Admin (MurSat Solutions):
--              - Directorio de comisionistas/vendedores (`admin_sales_agents`)
--              - Atribución de canal y vendedor en `merchants`
--              - Libro Mayor de Ingresos, Descuentos y Egresos (`admin_ledger_entries`)
--              - Registro de Comisiones 70% (1er pago) / 30% (2do pago) y Anuales Manuales (`admin_commission_records`)
--              - Blindaje estricto RLS + Triggers anti-tampering (solo Super-Admin / service_role)
-- ==============================================================================

-- 1. Tabla de Comisionistas / Vendedores (`admin_sales_agents`)
CREATE TABLE IF NOT EXISTS admin_sales_agents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(120) NOT NULL,
    phone VARCHAR(30),
    payout_account TEXT,
    first_payment_rate NUMERIC(5,2) NOT NULL DEFAULT 70.00,
    second_payment_rate NUMERIC(5,2) NOT NULL DEFAULT 30.00,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE')),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_sales_agents_status
    ON admin_sales_agents (status, created_at DESC);

-- 2. Extender `merchants` con atribución comercial (canal y vendedor asignado)
ALTER TABLE merchants
    ADD COLUMN IF NOT EXISTS acquisition_channel VARCHAR(40) NOT NULL DEFAULT 'directo',
    ADD COLUMN IF NOT EXISTS sales_agent_id UUID REFERENCES admin_sales_agents(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_merchants_sales_agent
    ON merchants (sales_agent_id);

-- 3. Libro Contable de Ingresos y Egresos (`admin_ledger_entries`)
CREATE TABLE IF NOT EXISTS admin_ledger_entries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entry_date DATE NOT NULL DEFAULT CURRENT_DATE,
    entry_type VARCHAR(15) NOT NULL CHECK (entry_type IN ('INCOME', 'EXPENSE')),
    category VARCHAR(50) NOT NULL,
    description TEXT NOT NULL,
    list_price_cop BIGINT NOT NULL DEFAULT 0,
    discount_cop BIGINT NOT NULL DEFAULT 0,
    amount_cop BIGINT NOT NULL CHECK (amount_cop >= 0),
    billing_cycle VARCHAR(20),
    payment_method VARCHAR(40) NOT NULL DEFAULT 'nequi',
    merchant_id UUID REFERENCES merchants(id) ON DELETE SET NULL,
    sales_agent_id UUID REFERENCES admin_sales_agents(id) ON DELETE SET NULL,
    invoice_reference VARCHAR(40),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_ledger_date_type
    ON admin_ledger_entries (entry_date DESC, entry_type);

CREATE INDEX IF NOT EXISTS idx_admin_ledger_category
    ON admin_ledger_entries (category, entry_date DESC);

CREATE INDEX IF NOT EXISTS idx_admin_ledger_merchant
    ON admin_ledger_entries (merchant_id, created_at DESC);

-- 4. Registro de Comisiones por Comercio y Venta (`admin_commission_records`)
CREATE TABLE IF NOT EXISTS admin_commission_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sales_agent_id UUID NOT NULL REFERENCES admin_sales_agents(id) ON DELETE RESTRICT,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    ledger_entry_id UUID REFERENCES admin_ledger_entries(id) ON DELETE SET NULL,
    payment_number INT NOT NULL DEFAULT 1 CHECK (payment_number >= 1),
    commission_type VARCHAR(25) NOT NULL DEFAULT 'AUTO_MONTHLY'
        CHECK (commission_type IN ('AUTO_MONTHLY', 'MANUAL_ANNUAL', 'MANUAL_CUSTOM')),
    plan_id VARCHAR(30),
    base_amount_cop BIGINT NOT NULL DEFAULT 0,
    rate_pct NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    commission_amount_cop BIGINT NOT NULL CHECK (commission_amount_cop >= 0),
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'CANCELLED')),
    earned_date DATE NOT NULL DEFAULT CURRENT_DATE,
    paid_at TIMESTAMPTZ,
    payout_ledger_entry_id UUID REFERENCES admin_ledger_entries(id) ON DELETE SET NULL,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_commissions_agent_status
    ON admin_commission_records (sales_agent_id, status, earned_date DESC);

CREATE INDEX IF NOT EXISTS idx_admin_commissions_merchant
    ON admin_commission_records (merchant_id, commission_type, status);

-- 5. Habilitar Row Level Security (RLS) estricto en las 3 tablas contables
ALTER TABLE admin_sales_agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_commission_records ENABLE ROW LEVEL SECURITY;

-- Políticas de aislamiento: ningún usuario comercial normal puede ver ni tocar estas tablas
DROP POLICY IF EXISTS "super_admin_read_sales_agents" ON admin_sales_agents;
CREATE POLICY "super_admin_read_sales_agents"
    ON admin_sales_agents
    FOR SELECT
    TO authenticated
    USING (auth.uid() = '44737b1e-254d-4014-9f24-34bcd9340768'::uuid);

DROP POLICY IF EXISTS "service_role_manage_sales_agents" ON admin_sales_agents;
CREATE POLICY "service_role_manage_sales_agents"
    ON admin_sales_agents
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "super_admin_read_ledger_entries" ON admin_ledger_entries;
CREATE POLICY "super_admin_read_ledger_entries"
    ON admin_ledger_entries
    FOR SELECT
    TO authenticated
    USING (auth.uid() = '44737b1e-254d-4014-9f24-34bcd9340768'::uuid);

DROP POLICY IF EXISTS "service_role_manage_ledger_entries" ON admin_ledger_entries;
CREATE POLICY "service_role_manage_ledger_entries"
    ON admin_ledger_entries
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "super_admin_read_commission_records" ON admin_commission_records;
CREATE POLICY "super_admin_read_commission_records"
    ON admin_commission_records
    FOR SELECT
    TO authenticated
    USING (auth.uid() = '44737b1e-254d-4014-9f24-34bcd9340768'::uuid);

DROP POLICY IF EXISTS "service_role_manage_commission_records" ON admin_commission_records;
CREATE POLICY "service_role_manage_commission_records"
    ON admin_commission_records
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

-- 6. Reforzar trigger anti-tampering en `merchants` protegiendo atribución de vendedor y canal
CREATE OR REPLACE FUNCTION prevent_merchant_billing_tampering()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    jwt_role TEXT := COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), current_user);
BEGIN
    IF jwt_role = 'authenticated' THEN
        IF NEW.subscription_status IS DISTINCT FROM OLD.subscription_status
           OR NEW.subscription_ends_at IS DISTINCT FROM OLD.subscription_ends_at
           OR NEW.subscription_expires_at IS DISTINCT FROM OLD.subscription_expires_at
           OR NEW.status IS DISTINCT FROM OLD.status
           OR NEW.plan_id IS DISTINCT FROM OLD.plan_id
           OR NEW.billing_cycle IS DISTINCT FROM OLD.billing_cycle
           OR NEW.monthly_alerts_used IS DISTINCT FROM OLD.monthly_alerts_used
           OR NEW.monthly_alerts_cap IS DISTINCT FROM OLD.monthly_alerts_cap
           OR NEW.alerts_reset_at IS DISTINCT FROM OLD.alerts_reset_at
           OR NEW.acquisition_channel IS DISTINCT FROM OLD.acquisition_channel
           OR NEW.sales_agent_id IS DISTINCT FROM OLD.sales_agent_id THEN
            RAISE EXCEPTION 'No autorizado: los campos comerciales de suscripción, límites y comisiones solo pueden modificarse desde la Admin API o backend.'
                USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

-- 7. Recargar caché de PostgREST
NOTIFY pgrst, 'reload schema';

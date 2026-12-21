-- Habilita RLS (deny-all) nas tabelas do schema public.
-- O backend acessa como dono/service_role, que ignora RLS; anon/authenticated
-- (PostgREST do Supabase) ficam bloqueados enquanto não houver policies.
-- Policies por tabela só entram se o frontend passar a acessar o Supabase direto.
-- Sem FORCE ROW LEVEL SECURITY de propósito: o dono (backend) precisa continuar passando.

ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "username_blacklist" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "wallets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "pix_keys" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "voices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "donations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "withdrawals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "transactions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "change_password" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "gateway_responses" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "donation_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "widgets" ENABLE ROW LEVEL SECURITY;

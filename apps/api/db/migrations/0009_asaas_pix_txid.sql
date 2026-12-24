-- Asaas: txid da cobranca e o payment.id do Asaas (ex.: pay_123456789),
-- que contem underscore -- o check da 0008 (so alfanumerico, txid BR
-- Code) rejeitaria a cobranca. Relaxa p/ [A-Za-z0-9_-]{1,64}, mesmo
-- formato aceito pelo webhook; unicidade global e RLS nao mudam.
alter table pix_charges drop constraint if exists pix_charges_txid_check;
alter table pix_charges
  add constraint pix_charges_txid_format
  check (txid ~ '^[A-Za-z0-9_-]{1,64}$');

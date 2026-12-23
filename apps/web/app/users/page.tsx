'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { apiFetch, errorMessage, qs } from '../lib/api';
import type { Branch, Customer, Role, User } from '../lib/types';
import {
  btnCls,
  btnDangerCls,
  btnSecondaryCls,
  Empty,
  ErrorBox,
  Field,
  inputCls,
  Loading,
  NoticeBox,
  Section,
  useRequireAuth,
} from '../lib/ui';

/** F9: gestao de usuarios, exclusiva do admin (middleware + guard + API). */

const ROLES: Role[] = ['admin', 'manager', 'attendant', 'technician', 'customer'];
const ROLE_LABELS: Record<Role, string> = {
  admin: 'Admin',
  manager: 'Gerente',
  attendant: 'Atendente',
  technician: 'Técnico',
  customer: 'Cliente',
};

interface UserForm {
  name: string;
  email: string;
  password: string;
  role: Role;
  branchId: string;
  /** F10: vinculo com o cliente (papel customer -> /portal/me/*). */
  customerId: string;
  isActive: boolean;
}

const emptyForm: UserForm = {
  name: '',
  email: '',
  password: '',
  role: 'attendant',
  branchId: '',
  customerId: '',
  isActive: true,
};

export default function UsersPage() {
  const ready = useRequireAuth(['admin']);
  const [users, setUsers] = useState<User[] | null>(null);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [activeFilter, setActiveFilter] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<User | null>(null);
  const [form, setForm] = useState<UserForm>(emptyForm);
  const [resetPassword, setResetPassword] = useState('');

  const load = useCallback(async () => {
    try {
      const [list, branchList, customerList] = await Promise.all([
        apiFetch<User[]>(
          `/users${qs({ search: search || undefined, role: roleFilter || undefined, isActive: activeFilter || undefined, limit: 100 })}`,
        ),
        apiFetch<Branch[]>('/branches'),
        apiFetch<Customer[]>(`/customers${qs({ limit: 100 })}`),
      ]);
      setUsers(list);
      setBranches(branchList);
      setCustomers(customerList);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [search, roleFilter, activeFilter]);

  useEffect(() => {
    if (ready) void load();
  }, [ready, load]);

  function startCreate() {
    setEditing(null);
    setForm(emptyForm);
    setResetPassword('');
    setError(null);
    setNotice(null);
  }

  function startEdit(user: User) {
    setEditing(user);
    setForm({
      name: user.name,
      email: user.email,
      password: '',
      role: user.roles[0] ?? 'attendant',
      branchId: user.role_assignments[0]?.branch_id ?? '',
      customerId: user.customer_id ?? '',
      isActive: user.is_active,
    });
    setResetPassword('');
    setError(null);
    setNotice(null);
  }

  async function run(action: () => Promise<unknown>, success: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      setNotice(success);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const payload = {
      name: form.name.trim(),
      email: form.email.trim(),
      role: form.role,
      branchId: form.branchId || null,
      customerId: form.role === 'customer' ? form.customerId || null : null,
      isActive: form.isActive,
    };
    if (editing) {
      await run(
        () => apiFetch(`/users/${editing.id}`, { method: 'PATCH', body: payload }),
        `Usuário ${form.email} atualizado.`,
      );
    } else {
      await run(
        () =>
          apiFetch('/users', {
            method: 'POST',
            body: { ...payload, password: form.password },
          }),
        `Usuário ${form.email} criado.`,
      );
      startCreate();
    }
  }

  async function toggleActive(user: User) {
    const action = user.is_active ? 'deactivate' : 'activate';
    if (user.is_active && !window.confirm(`Inativar ${user.email}? As sessões dele serão revogadas.`)) {
      return;
    }
    await run(
      () => apiFetch(`/users/${user.id}/${action}`, { method: 'POST' }),
      user.is_active ? `${user.email} inativado.` : `${user.email} reativado.`,
    );
    if (editing?.id === user.id) setEditing(null);
  }

  async function handleResetPassword() {
    if (!editing) return;
    await run(
      () =>
        apiFetch(`/users/${editing.id}/reset-password`, {
          method: 'POST',
          body: { password: resetPassword },
        }),
      `Senha de ${editing.email} redefinida; sessões revogadas.`,
    );
    setResetPassword('');
  }

  if (!ready) {
    return (
      <main className="mx-auto max-w-6xl px-4 py-10">
        <Loading />
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-6xl space-y-4 px-4 py-6">
      <h1 className="text-xl font-semibold">Usuários</h1>
      <ErrorBox message={error} />
      <NoticeBox message={notice} />

      <Section title="Usuários do tenant">
        <div className="mb-3 flex flex-wrap gap-2">
          <input
            className={`${inputCls} max-w-xs`}
            placeholder="Buscar por nome ou e-mail"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            className={`${inputCls} max-w-44`}
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value)}
          >
            <option value="">Todos os papéis</option>
            {ROLES.map((role) => (
              <option key={role} value={role}>
                {ROLE_LABELS[role]}
              </option>
            ))}
          </select>
          <select
            className={`${inputCls} max-w-44`}
            value={activeFilter}
            onChange={(e) => setActiveFilter(e.target.value)}
          >
            <option value="">Ativos e inativos</option>
            <option value="true">Só ativos</option>
            <option value="false">Só inativos</option>
          </select>
        </div>
        {users === null ? (
          <Loading />
        ) : users.length === 0 ? (
          <Empty text="Nenhum usuário encontrado." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-200 text-xs text-zinc-500">
                  <th className="py-2 pr-3">Nome</th>
                  <th className="py-2 pr-3">E-mail</th>
                  <th className="py-2 pr-3">Papel</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2">Ações</th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.id} className="border-b border-zinc-100">
                    <td className="py-2 pr-3 font-medium">{user.name}</td>
                    <td className="py-2 pr-3">{user.email}</td>
                    <td className="py-2 pr-3">
                      {user.roles.map((role) => ROLE_LABELS[role]).join(', ') || '—'}
                      {user.customer_name ? ` · ${user.customer_name}` : ''}
                    </td>
                    <td className="py-2 pr-3">{user.is_active ? 'Ativo' : 'Inativo'}</td>
                    <td className="py-2">
                      <div className="flex gap-2">
                        <button
                          type="button"
                          className={btnSecondaryCls}
                          disabled={busy}
                          onClick={() => startEdit(user)}
                        >
                          Editar
                        </button>
                        <button
                          type="button"
                          className={user.is_active ? btnDangerCls : btnSecondaryCls}
                          disabled={busy}
                          onClick={() => void toggleActive(user)}
                        >
                          {user.is_active ? 'Inativar' : 'Ativar'}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section
        title={editing ? `Editar ${editing.email}` : 'Novo usuário'}
        actions={
          editing ? (
            <button type="button" className={btnSecondaryCls} onClick={startCreate}>
              Cancelar edição
            </button>
          ) : undefined
        }
      >
        <form onSubmit={(event) => void handleSubmit(event)} className="grid gap-3 sm:grid-cols-2">
          <Field label="Nome">
            <input
              className={inputCls}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              required
            />
          </Field>
          <Field label="E-mail">
            <input
              className={inputCls}
              type="email"
              value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
              required
            />
          </Field>
          {!editing && (
            <Field label="Senha inicial (mín. 8 caracteres)">
              <input
                className={inputCls}
                type="password"
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
                required
                minLength={8}
                autoComplete="new-password"
              />
            </Field>
          )}
          <Field label="Papel">
            <select
              className={inputCls}
              value={form.role}
              onChange={(e) => setForm({ ...form, role: e.target.value as Role })}
            >
              {ROLES.map((role) => (
                <option key={role} value={role}>
                  {ROLE_LABELS[role]}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Filial (vazio = todas)">
            <select
              className={inputCls}
              value={form.branchId}
              onChange={(e) => setForm({ ...form, branchId: e.target.value })}
            >
              <option value="">Todas as filiais</option>
              {branches.map((branch) => (
                <option key={branch.id} value={branch.id}>
                  {branch.name} ({branch.code})
                </option>
              ))}
            </select>
          </Field>
          {form.role === 'customer' && (
            <Field label="Cliente vinculado (área do cliente)">
              <select
                className={inputCls}
                value={form.customerId}
                onChange={(e) => setForm({ ...form, customerId: e.target.value })}
              >
                <option value="">Sem vínculo (sem acesso ao portal)</option>
                {customers.map((customer) => (
                  <option key={customer.id} value={customer.id}>
                    {customer.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <label className="flex items-center gap-2 text-sm text-zinc-700">
            <input
              type="checkbox"
              checked={form.isActive}
              onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
            />
            Ativo
          </label>
          <div className="sm:col-span-2">
            <button type="submit" className={btnCls} disabled={busy}>
              {busy ? 'Salvando…' : editing ? 'Salvar alterações' : 'Criar usuário'}
            </button>
          </div>
        </form>

        {editing && (
          <div className="mt-4 border-t border-zinc-100 pt-4">
            <Field label="Resetar senha (mín. 8 caracteres; revoga as sessões)">
              <div className="flex gap-2">
                <input
                  className={inputCls}
                  type="password"
                  value={resetPassword}
                  onChange={(e) => setResetPassword(e.target.value)}
                  minLength={8}
                  autoComplete="new-password"
                />
                <button
                  type="button"
                  className={btnSecondaryCls}
                  disabled={busy || resetPassword.length < 8}
                  onClick={() => void handleResetPassword()}
                >
                  Resetar
                </button>
              </div>
            </Field>
          </div>
        )}
      </Section>
    </main>
  );
}

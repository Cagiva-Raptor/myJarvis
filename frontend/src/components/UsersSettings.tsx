/**
 * Users, roles and sharing for the Settings page.
 *
 * Each user gets a role. A role is a set of permissions that the app checks.
 * Data sources keep one owner; the owner can share a source with one or more
 * users without copying its data into anyone else's knowledge base.
 */

import { useCallback, useEffect, useState } from 'react';
import { Trash2, UserPlus, Share2, X } from 'lucide-react';
import {
  createShare,
  createUser,
  deleteShare,
  deleteUser,
  listRoles,
  listShares,
  listUsers,
  setRolePermissions,
  updateUser,
  type Role,
  type Share,
  type User,
} from '../lib/users';
import { useAuth, signOut } from '../lib/auth';

const fieldStyle: React.CSSProperties = {
  background: 'var(--color-bg-tertiary)',
  border: '1px solid var(--color-border)',
  color: 'var(--color-text)',
};

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="setting-row flex items-center justify-between gap-3 py-3">
      <div className="text-sm min-w-0">{label}</div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

export function UsersSettings() {
  const auth = useAuth();
  const [users, setUsers] = useState<User[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [permissions, setPermissions] = useState<Record<string, string>>({});
  const [shares, setShares] = useState<Share[]>([]);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  const [newName, setNewName] = useState('');
  const [newDisplay, setNewDisplay] = useState('');
  const [newRole, setNewRole] = useState('member');
  const [newPassword, setNewPassword] = useState('');
  const [newFace, setNewFace] = useState('');
  const [shareUser, setShareUser] = useState<Record<string, string>>({});

  const [editRole, setEditRole] = useState('');
  const [draftPermissions, setDraftPermissions] = useState<string[]>([]);
  const [passwordFor, setPasswordFor] = useState<string | null>(null);
  const [passwordValue, setPasswordValue] = useState('');

  const allow = auth.user?.permissions?.includes('users') ?? false;

  const refresh = useCallback(async () => {
    if (!allow) return;
    try {
      const [userList, roleList, shareList] = await Promise.all([
        listUsers(),
        listRoles(),
        listShares(),
      ]);
      setUsers(userList.users);
      setRoles(roleList.roles);
      setPermissions(roleList.permissions);
      setShares(shareList.resources);
      setError('');
      setEditRole((current) => current || roleList.roles[0]?.name || '');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load users');
    }
  }, [allow]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const role = roles.find((r) => r.name === editRole);
    if (role) setDraftPermissions(role.permissions);
  }, [editRole, roles]);

  if (!allow) {
    return (
      <p className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
        Only an admin can manage users and roles.
      </p>
    );
  }

  const handleCreate = async () => {
    if (!newName.trim()) {
      setError('Give the user a name.');
      return;
    }
    try {
      await createUser({
        username: newName.trim(),
        display_name: newDisplay.trim(),
        role: newRole,
        password: newPassword,
        face_name: newFace.trim(),
      });
      setNewName('');
      setNewDisplay('');
      setNewPassword('');
      setNewFace('');
      setNote('User created.');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the user');
    }
  };

  const handleSaveRole = async () => {
    try {
      await setRolePermissions(editRole, draftPermissions);
      setNote(`Saved the ${editRole} role.`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the role');
    }
  };

  const handleRoleChange = async (user: User, role: string) => {
    try {
      await updateUser(user.id, { role });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change the role');
    }
  };

  const handlePassword = async (user: User) => {
    if (!passwordValue) return;
    try {
      await updateUser(user.id, { password: passwordValue });
      setPasswordFor(null);
      setPasswordValue('');
      setNote(`Password set for ${user.display_name}.`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not set the password');
    }
  };

  const handleDelete = async (user: User) => {
    try {
      await deleteUser(user.id);
      setNote(`Removed ${user.display_name}.`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove the user');
    }
  };

  const handleShare = async (resource: Share) => {
    const userId = shareUser[resource.resource_id];
    if (!userId) return;
    try {
      await createShare({
        resource_type: resource.resource_type,
        resource_id: resource.resource_id,
        user_id: userId,
      });
      setNote(`Shared ${resource.resource_id}.`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not share this source');
    }
  };

  return (
    <div className="space-y-5">
      {error && (
        <div className="text-xs px-3 py-2 rounded-lg" style={{ background: 'color-mix(in srgb, var(--color-error) 10%, transparent)', color: 'var(--color-error)' }}>
          {error}
        </div>
      )}
      {note && (
        <div className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
          {note}
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <div className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
          Signed in as <strong>{auth.user?.display_name}</strong> ({auth.user?.role})
        </div>
        <button
          onClick={() => void signOut()}
          className="text-xs px-2 py-1 rounded cursor-pointer"
          style={fieldStyle}
        >
          Sign out
        </button>
      </div>

      <div>
        <div className="text-xs font-semibold mb-2" style={{ color: 'var(--color-text-secondary)' }}>
          USERS
        </div>
        <div className="space-y-2">
          {users.map((user) => (
            <div
              key={user.id}
              className="rounded-lg px-3 py-2"
              style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)' }}
            >
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-medium">{user.display_name}</span>
                <span className="text-[10px]" style={{ color: 'var(--color-text-tertiary)' }}>
                  @{user.username}
                  {user.face_name ? ` · face: ${user.face_name}` : ''}
                  {user.has_password ? ' · password set' : ' · face login only'}
                </span>
                {auth.user?.id === user.id && (
                  <span className="text-[10px] px-1.5 rounded" style={{ background: 'var(--color-accent)', color: '#04070c' }}>
                    you
                  </span>
                )}
                <select
                  value={user.role}
                  onChange={(e) => void handleRoleChange(user, e.target.value)}
                  className="ml-auto text-xs px-2 py-1 rounded outline-none cursor-pointer"
                  style={fieldStyle}
                  aria-label={`Role for ${user.display_name}`}
                >
                  {roles.map((role) => (
                    <option key={role.name} value={role.name}>
                      {role.name}
                    </option>
                  ))}
                </select>
                <button
                  onClick={() => {
                    setPasswordFor(passwordFor === user.id ? null : user.id);
                    setPasswordValue('');
                  }}
                  className="text-[11px] px-2 py-1 rounded cursor-pointer"
                  style={fieldStyle}
                >
                  Password
                </button>
                {auth.user?.id !== user.id && (
                  <button
                    onClick={() => void handleDelete(user)}
                    aria-label={`Remove ${user.display_name}`}
                    className="p-1 rounded cursor-pointer"
                    style={{ color: 'var(--color-text-tertiary)' }}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
              {passwordFor === user.id && (
                <div className="flex items-center gap-2 mt-2">
                  <input
                    type="password"
                    value={passwordValue}
                    onChange={(e) => setPasswordValue(e.target.value)}
                    placeholder="New password"
                    className="flex-1 text-xs px-2 py-1 rounded outline-none"
                    style={fieldStyle}
                  />
                  <button
                    onClick={() => void handlePassword(user)}
                    className="text-[11px] px-2 py-1 rounded cursor-pointer"
                    style={fieldStyle}
                  >
                    Save
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      <div>
        <div className="text-xs font-semibold mb-2" style={{ color: 'var(--color-text-secondary)' }}>
          NEW USER
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="User name"
            className="text-xs px-2 py-1.5 rounded outline-none"
            style={fieldStyle}
          />
          <input
            value={newDisplay}
            onChange={(e) => setNewDisplay(e.target.value)}
            placeholder="Display name"
            className="text-xs px-2 py-1.5 rounded outline-none"
            style={fieldStyle}
          />
          <select
            value={newRole}
            onChange={(e) => setNewRole(e.target.value)}
            className="text-xs px-2 py-1.5 rounded outline-none cursor-pointer"
            style={fieldStyle}
            aria-label="Role for the new user"
          >
            {roles.map((role) => (
              <option key={role.name} value={role.name}>
                {role.name}
              </option>
            ))}
          </select>
          <input
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder="Password (optional)"
            className="text-xs px-2 py-1.5 rounded outline-none"
            style={fieldStyle}
          />
          <input
            value={newFace}
            onChange={(e) => setNewFace(e.target.value)}
            placeholder="Face name (for face login)"
            className="text-xs px-2 py-1.5 rounded outline-none"
            style={fieldStyle}
          />
          <button
            onClick={() => void handleCreate()}
            className="flex items-center justify-center gap-1.5 text-xs px-2 py-1.5 rounded cursor-pointer"
            style={{ background: 'var(--color-accent)', color: '#04070c' }}
          >
            <UserPlus size={13} /> Create user
          </button>
        </div>
      </div>

      <div>
        <div className="text-xs font-semibold mb-2" style={{ color: 'var(--color-text-secondary)' }}>
          ROLE PERMISSIONS
        </div>
        <div className="flex items-center gap-2 mb-2">
          <select
            value={editRole}
            onChange={(e) => setEditRole(e.target.value)}
            className="text-xs px-2 py-1 rounded outline-none cursor-pointer"
            style={fieldStyle}
            aria-label="Role to edit"
          >
            {roles.map((role) => (
              <option key={role.name} value={role.name}>
                {role.name}
              </option>
            ))}
          </select>
          <button
            onClick={() => void handleSaveRole()}
            className="text-xs px-2 py-1 rounded cursor-pointer"
            style={fieldStyle}
          >
            Save role
          </button>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1">
          {Object.entries(permissions).map(([id, label]) => (
            <label key={id} className="flex items-center gap-2 text-xs cursor-pointer py-0.5">
              <input
                type="checkbox"
                checked={draftPermissions.includes(id)}
                onChange={(e) =>
                  setDraftPermissions((prev) =>
                    e.target.checked ? [...prev, id] : prev.filter((p) => p !== id),
                  )
                }
              />
              {label}
            </label>
          ))}
        </div>
      </div>

      <div>
        <div className="flex items-center gap-1.5 text-xs font-semibold mb-2" style={{ color: 'var(--color-text-secondary)' }}>
          <Share2 size={12} /> SHARED DATA SOURCES
        </div>
        <p className="text-[11px] mb-2" style={{ color: 'var(--color-text-tertiary)' }}>
          A shared mailbox, chat or agenda stays with its owner. The other user gets access, not a
          copy, so nothing extra goes into their knowledge base.
        </p>
        {shares.length === 0 && (
          <div className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
            No data sources found yet.
          </div>
        )}
        <div className="space-y-2">
          {shares.map((resource) => (
            <div
              key={`${resource.resource_type}:${resource.resource_id}`}
              className="rounded-lg px-3 py-2"
              style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)' }}
            >
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-medium">{resource.resource_id}</span>
                <span className="text-[10px]" style={{ color: 'var(--color-text-tertiary)' }}>
                  owner: {resource.owner_name}
                </span>
                <div className="ml-auto flex items-center gap-1.5">
                  <select
                    value={shareUser[resource.resource_id] ?? ''}
                    onChange={(e) =>
                      setShareUser((prev) => ({ ...prev, [resource.resource_id]: e.target.value }))
                    }
                    className="text-[11px] px-1.5 py-0.5 rounded outline-none cursor-pointer"
                    style={fieldStyle}
                    aria-label={`Share ${resource.resource_id} with`}
                  >
                    <option value="">Share with…</option>
                    {users
                      .filter((u) => u.id !== auth.user?.id)
                      .map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.display_name}
                        </option>
                      ))}
                  </select>
                  <button
                    onClick={() => void handleShare(resource)}
                    className="text-[11px] px-2 py-0.5 rounded cursor-pointer"
                    style={fieldStyle}
                  >
                    Share
                  </button>
                </div>
              </div>
              {resource.shares.length > 0 && (
                <div className="flex flex-wrap gap-1.5 mt-1.5">
                  {resource.shares.map((share) => (
                    <span
                      key={share.user_id}
                      className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded"
                      style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}
                    >
                      {share.user_name || share.user_id}
                      <button
                        onClick={() =>
                          void deleteShare(
                            resource.resource_type,
                            resource.resource_id,
                            share.user_id,
                          ).then(refresh)
                        }
                        aria-label={`Stop sharing with ${share.user_name}`}
                        className="cursor-pointer"
                        style={{ color: 'var(--color-text-tertiary)' }}
                      >
                        <X size={10} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

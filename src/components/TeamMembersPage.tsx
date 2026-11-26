import { useState } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { useAnalytics } from '../hooks/useAnalytics'
import { money, number, timeLabel, type Employee, type EmployeeActivity } from '../lib/analytics'
import { getErrorMessage, withTimeout } from '../lib/errors'
import { workspaceRoleLabels, type Lead, type WorkspaceRole } from '../types'
import { AnalyticsStatus, EmployeeDetails } from './EmployeePage'
import { UserAvatar } from './UserAvatar'

type Sort = 'today' | 'total' | 'earnings' | 'last_activity'

export function TeamMembersPage({ client, workspaceId, ownerId, canManageRoles, leads, revision }: {
  client: SupabaseClient; workspaceId: string; ownerId: string; canManageRoles: boolean; leads: Lead[]; revision: number
}) {
  const directory = useAnalytics<Employee[]>(client, 'crm_team_members', { p_workspace_id: workspaceId }, revision)
  const [selected, setSelected] = useState('')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<Sort>('today')
  const [changingRole, setChangingRole] = useState<{ id: string; role: WorkspaceRole } | null>(null)
  const [roleError, setRoleError] = useState('')
  const members = directory.data ?? []
  const filtered = members.filter((member) => member.login.toLocaleLowerCase('ru-RU').includes(query.trim().toLocaleLowerCase('ru-RU')))
    .sort((a, b) => sort === 'last_activity'
      ? (b.last_activity ?? '').localeCompare(a.last_activity ?? '')
      : (b[sort] - a[sort]) || a.login.localeCompare(b.login, 'ru'))

  const changeRole = async (id: string, role: WorkspaceRole) => {
    setChangingRole({ id, role })
    setRoleError('')
    try {
      const { error } = await withTimeout(client.rpc('crm_set_workspace_member_role', {
        p_workspace_id: workspaceId, p_user_id: id, p_role: role,
      }))
      if (error) throw error
      directory.refresh()
    } catch (error) {
      setRoleError(getErrorMessage(error))
    } finally {
      setChangingRole(null)
    }
  }

  return <div className="page analytics-page">
    <div className="page-heading"><div><h1>Пользователи</h1><p>Участники команды и их показатели</p></div></div>
    <AnalyticsStatus error={directory.error} loading={!directory.data} refresh={directory.refresh} />
    {roleError && <div className="error-box" role="alert">{roleError}</div>}
    {directory.data && (selected ? <div className="analytics-stack">
      <div className="analytics-panel employee-switch">
        <button className="button secondary" onClick={() => setSelected('')}>К списку пользователей</button>
        <label className="field"><span>Сотрудник</span><select aria-label="Сотрудник" value={selected} onChange={(event) => setSelected(event.target.value)}>
          {members.map((member) => <option key={member.id} value={member.id}>{member.login}</option>)}
        </select></label>
      </div>
      <SelectedEmployee key={selected} client={client} workspaceId={workspaceId} userId={selected}
        revision={revision} leads={leads} onSaved={directory.refresh} />
    </div> : <section className="analytics-panel">
      <div className="analytics-directory-filter">
        <label className="field"><span>Поиск сотрудника</span><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <label className="field"><span>Сортировка</span><select value={sort} onChange={(event) => setSort(event.target.value as Sort)}>
          <option value="today">По рассылкам за сегодня</option><option value="total">По рассылкам за всё время</option>
          <option value="last_activity">По последней рассылке</option><option value="earnings">По заработку</option>
        </select></label>
      </div>
      {filtered.length ? <div className="analytics-table-scroll"><table className="analytics-table">
        <thead><tr><th>Пользователь</th><th>Роль</th><th>Сегодня</th><th>Рассылок всего</th><th>Заработано</th><th>Последняя рассылка</th></tr></thead>
        <tbody>{filtered.map((member) => {
          const role = member.role ?? (member.id === ownerId ? 'admin' : 'employee')
          return <tr key={member.id}>
            <td><button className="analytics-name" onClick={() => setSelected(member.id)}>
              <UserAvatar login={member.login} url={member.avatar_url} />{member.login}
            </button></td>
            <td>{canManageRoles && member.id !== ownerId && member.role
              ? <select className="member-role-select" aria-label={`Роль ${member.login}`}
                value={changingRole?.id === member.id ? changingRole.role : role} disabled={Boolean(changingRole)}
                onChange={(event) => void changeRole(member.id, event.target.value as WorkspaceRole)}>
                <option value="admin">{workspaceRoleLabels.admin}</option>
                <option value="employee">{workspaceRoleLabels.employee}</option>
              </select>
              : <span className={`badge member-role ${role}`}>{workspaceRoleLabels[role]}</span>}</td>
            <td>{number.format(member.today)}</td><td>{number.format(member.total)}</td><td>{money(member.earnings)}</td>
            <td>{member.last_activity ? timeLabel(member.last_activity) : '—'}</td>
          </tr>
        })}</tbody>
      </table></div> : <p className="muted">Пользователи не найдены.</p>}
    </section>)}
  </div>
}

function SelectedEmployee({ client, workspaceId, userId, revision, leads, onSaved }: {
  client: SupabaseClient; workspaceId: string; userId: string; revision: number; leads: Lead[]; onSaved: () => void
}) {
  const report = useAnalytics<EmployeeActivity>(client, 'crm_employee_activity',
    { p_workspace_id: workspaceId, p_user_id: userId }, revision)
  return <>
    <AnalyticsStatus error={report.error} loading={!report.data} refresh={report.refresh} />
    {report.data && <EmployeeDetails client={client} workspaceId={workspaceId} userId={userId} revision={revision}
      admin editActivity leads={leads} activity={report.data} onSaved={() => { report.refresh(); onSaved() }} />}
  </>
}

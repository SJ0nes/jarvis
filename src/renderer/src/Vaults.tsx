// The vaults Jarvis may use, each read only or read and write: shared by first-run setup and Settings.
import { api, type Vault } from './api'
import { Icon } from './icons'

export function VaultList({ vaults, change }: { vaults: Vault[]; change: (next: Vault[]) => void }) {
  return (
    <>
      {vaults.map((v, i) => (
        <div key={v.path} className="vault-row">
          <span className="vault-path" title={v.path}>{v.path}</span>
          <select className="field" aria-label={`Access to ${v.path}`} value={v.access} onChange={(e) => change(vaults.map((x, j) => (j === i ? { ...x, access: e.target.value as Vault['access'] } : x)))}>
            <option value="read">Read only</option>
            <option value="write">Read and write</option>
          </select>
          <button type="button" className="ibtn" aria-label={`Remove ${v.path}`} onClick={() => change(vaults.filter((_, j) => j !== i))}><Icon name="close" size={18} /></button>
        </div>
      ))}
    </>
  )
}

export const hasVault = (vaults: Vault[], dir: string): boolean => vaults.some((v) => v.path.toLowerCase() === dir.toLowerCase())

/** Asks for a folder and returns the list with it added read only, or null when nothing new was picked. */
export async function pickVault(vaults: Vault[]): Promise<Vault[] | null> {
  const dir = await api.pickFolder()
  return dir && !hasVault(vaults, dir) ? [...vaults, { path: dir, access: 'read' }] : null
}

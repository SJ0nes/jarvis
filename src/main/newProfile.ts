// The profile a first run saves. New-user defaults live here, not in defaultProfile or DEFAULT_BRIEF:
// loadProfile merges those into profiles that already exist, which must behave as before.
import { homedir } from 'node:os'
import { DEFAULT_BRIEF } from './brief.ts'
import { defaultProfile, type Profile } from './profile.ts'

export function newProfile(dataDir: string, form: Partial<Profile>, home = homedir()): Profile {
  // A new profile has been shown the model choice, so it is never offered Auto.
  return { ...defaultProfile(dataDir, home), directorModel: 'sonnet', brief: { ...DEFAULT_BRIEF, enabled: false }, ...form, autoOffered: true }
}

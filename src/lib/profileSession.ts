const TAB_PROFILE_STORAGE_KEY = 'my_gpt_archive_tab_profile_id';

let activeProfileIdCache: string | null = null;

export function getInitialTabProfileId(): string | null {
  if (activeProfileIdCache) return activeProfileIdCache;
  try {
    const params = new URLSearchParams(window.location.search);
    const urlProfile = params.get('profile')?.trim();
    if (urlProfile) {
      activeProfileIdCache = urlProfile;
      sessionStorage.setItem(TAB_PROFILE_STORAGE_KEY, urlProfile);
      return urlProfile;
    }
    const stored = sessionStorage.getItem(TAB_PROFILE_STORAGE_KEY)?.trim();
    if (stored) {
      activeProfileIdCache = stored;
      return stored;
    }
  } catch {
    // ignore storage/URL access errors
  }
  return null;
}

export function getActiveTabProfileId(): string | null {
  return activeProfileIdCache || getInitialTabProfileId();
}

export function setActiveTabProfileId(profileId: string): void {
  activeProfileIdCache = profileId;
  try {
    sessionStorage.setItem(TAB_PROFILE_STORAGE_KEY, profileId);
    const url = new URL(window.location.href);
    url.searchParams.set('profile', profileId);
    window.history.replaceState(window.history.state, '', url.toString());
  } catch {
    // ignore
  }
}

export function clearActiveTabProfileId(): void {
  activeProfileIdCache = null;
  try {
    sessionStorage.removeItem(TAB_PROFILE_STORAGE_KEY);
    const url = new URL(window.location.href);
    url.searchParams.delete('profile');
    window.history.replaceState(window.history.state, '', url.toString());
  } catch {
    // ignore
  }
}

export function buildProfileTabUrl(profileId: string): string {
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('profile', profileId);
    return url.toString();
  } catch {
    return `?profile=${encodeURIComponent(profileId)}`;
  }
}

export function appendProfileQuery(url: string): string {
  const pid = getActiveTabProfileId();
  if (!pid || !url.startsWith('/api/attachments/')) return url;
  if (url.includes('profile=')) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}profile=${encodeURIComponent(pid)}`;
}

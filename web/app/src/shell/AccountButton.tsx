import { ArrowUpRight, ChevronsUpDown, User } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { Menu, MenuHeader, MenuItem, MenuSeparator } from '@/components/Menu';
import { useIntegrationsStatus } from '@/data/integrations';
import { useRefreshYtAuth, useSelectChannel, useSetConnected, useYtAuth } from '@/extension/useYtAuth';
import { apiFetch } from '@/lib/apiClient';

const SIGN_IN_URL = 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https://music.youtube.com/';

const pill =
  'self-start rounded-[16px] bg-key px-3.5 py-[5px] type-[600_13px/18px] text-white hover:brightness-[1.08] disabled:opacity-60';
const avatar = 'inline-grid flex-none place-items-center rounded-full bg-quinary object-cover type-[600_11px/1] text-secondary';

function Avatar({ src, name, size }: { src: string | null; name: string; size: number }) {
  return src ? (
    <img className={avatar} src={src} alt="" width={size} height={size} referrerPolicy="no-referrer" />
  ) : (
    <span className={avatar} style={{ width: size, height: size }} aria-hidden="true">
      {name ? name.slice(0, 1).toUpperCase() : <User size={12} />}
    </span>
  );
}

export function AccountButton() {
  const status = useYtAuth();
  const integrations = useIntegrationsStatus();
  const select = useSelectChannel();
  const connect = useSetConnected();
  const refresh = useRefreshYtAuth();
  const navigate = useNavigate();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [profileName, setProfileName] = useState('BASA Listener');
  const close = useCallback(() => setAnchor(null), []);

  useEffect(() => {
    void apiFetch<{ user: { displayName: string } }>('/api/auth/me')
      .then((d) => {
        if (d.user?.displayName) setProfileName(d.user.displayName);
      })
      .catch(() => {});
  }, []);

  if (status.state === 'ready' && status.auth.browserSignedIn && status.auth.connected && status.auth.active) {
    const { auth } = status;
    const active = auth.active!;
    const multiple = auth.accounts.flatMap((a) => a.channels).length > 1;
    return (
      <>
        <button
          className="flex w-full min-w-0 items-center gap-2 rounded-nav px-1 py-1.5 text-start type-body-reduced text-primary hover:bg-quinary aria-expanded:bg-quinary"
          aria-haspopup="menu"
          aria-expanded={anchor !== null}
          onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
        >
          <Avatar src={active.avatarUrl} name={active.name} size={24} />
          <span className="min-w-0 flex-1 truncate">{active.name}</span>
          {multiple && <ChevronsUpDown size={14} strokeWidth={2} className="flex-none text-secondary" />}
        </button>
        {anchor && (
          <Menu anchor={anchor} placement="above-start" onClose={close} label="Account">
            {auth.accounts.map((account) => (
              <div key={account.authUser} role="group" aria-label={account.email ?? account.name}>
                <MenuHeader>{account.email ?? account.name}</MenuHeader>
                {account.channels.map((channel) => (
                  <MenuItem
                    key={channel.id}
                    checked={channel.id === active.id}
                    icon={<Avatar src={channel.avatarUrl} name={channel.name} size={20} />}
                    trailing={channel.brand ? 'Brand' : undefined}
                    onSelect={() => {
                      close();
                      if (channel.id !== active.id) select.mutate(channel.id);
                    }}
                  >
                    {channel.name}
                  </MenuItem>
                ))}
              </div>
            ))}
            <MenuSeparator />
            <MenuItem
              onSelect={() => {
                close();
                window.open(SIGN_IN_URL.replace('ServiceLogin', 'AddSession'), '_blank', 'noreferrer');
              }}
              trailing={<ArrowUpRight size={13} />}
            >
              Add Account
            </MenuItem>
            <MenuItem
              destructive
              onSelect={() => {
                close();
                connect.mutate(false);
              }}
            >
              Disconnect from BASA
            </MenuItem>
          </Menu>
        )}
      </>
    );
  }

  if (status.state === 'ready' && status.auth.browserSignedIn && !status.auth.connected) {
    return (
      <button className={pill} onClick={() => connect.mutate(true)} disabled={connect.isPending}>
        Connect YouTube Music
      </button>
    );
  }

  if (status.state === 'ready' && status.auth.browserSignedIn && !status.auth.active) {
    return (
      <button className={pill} title={status.auth.problem ?? undefined} onClick={() => refresh.mutate()} disabled={refresh.isPending}>
        {refresh.isPending ? 'Reading account…' : 'Retry YouTube Sign-In'}
      </button>
    );
  }

  const googleAccount = integrations.data?.accounts?.google;
  if (googleAccount?.connected) {
    return (
      <button
        type="button"
        onClick={() => void navigate('/settings/youtube')}
        className="flex w-full min-w-0 items-center gap-2 rounded-nav px-1 py-1.5 text-start type-body-reduced text-primary hover:bg-quinary"
      >
        <Avatar src={googleAccount.avatarUrl ?? null} name={googleAccount.displayName || 'Google'} size={24} />
        <span className="min-w-0 flex-1 truncate">
          {googleAccount.needsReconnect ? 'Reconnect Google' : googleAccount.displayName || 'YouTube Music'}
        </span>
      </button>
    );
  }

  const spotifyAccount = integrations.data?.accounts?.spotify;
  if (spotifyAccount?.connected) {
    return (
      <button
        type="button"
        onClick={() => void navigate('/spotify')}
        className="flex w-full min-w-0 items-center gap-2 rounded-nav px-1 py-1.5 text-start type-body-reduced text-primary hover:bg-quinary"
      >
        <Avatar src={spotifyAccount.avatarUrl ?? null} name={spotifyAccount.displayName || 'Spotify'} size={24} />
        <span className="min-w-0 flex-1 truncate">
          {spotifyAccount.needsReconnect ? 'Reconnect Spotify' : spotifyAccount.displayName || 'Spotify'}
        </span>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => void navigate('/settings')}
      className="flex w-full min-w-0 items-center gap-2 rounded-nav px-1 py-1.5 text-start type-body-reduced text-secondary hover:bg-quinary hover:text-primary"
    >
      <Avatar src={null} name={profileName} size={24} />
      <span className="min-w-0 flex-1 truncate">{profileName}</span>
    </button>
  );
}

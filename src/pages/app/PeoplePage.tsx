import { lazy, Suspense, useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Users, Layers, Plus, Share2, QrCode, Camera } from 'lucide-react';
import { PageHeader } from '../../components/layout/PageHeader';
import { Spinner } from '../../components/ui/Spinner';
import { FriendsPage } from './FriendsPage';
import { GroupsPage } from './GroupsPage';

const ShareInviteModal = lazy(() =>
  import('../../components/ui/ShareInviteModal').then((m) => ({ default: m.ShareInviteModal }))
);
const InviteQrScanner = lazy(() =>
  import('../../components/ui/InviteQrScanner').then((m) => ({ default: m.InviteQrScanner }))
);

export function PeoplePage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const urlTab = searchParams.get('tab') === 'groups' ? 'groups' : 'friends';
  const [activeTab, setActiveTab] = useState<'friends' | 'groups'>(urlTab);
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [showInviteScanner, setShowInviteScanner] = useState(false);

  useEffect(() => {
    setActiveTab(urlTab);
  }, [urlTab]);

  const switchTab = (tab: 'friends' | 'groups') => {
    setActiveTab(tab);
    setSearchParams(tab === 'groups' ? { tab: 'groups' } : {}, { replace: true });
  };

  const handleInviteScan = (token: string) => {
    setShowInviteScanner(false);
    navigate(`/invite/${token}`);
  };

  return (
    <div>
      <PageHeader
        title="People"
        actions={
          <div className="flex items-center gap-1">
            {activeTab === 'friends' ? (
              <>
                <button
                  type="button"
                  onClick={() => setShowInviteScanner(true)}
                  className="btn-ghost min-h-10 rounded-full p-2"
                  aria-label="Scan invitation QR code"
                >
                  <Camera size={19} />
                </button>
                <button
                  type="button"
                  onClick={() => setShowInviteModal(true)}
                  className="btn-secondary min-h-9 gap-1.5 rounded-full px-3 py-1.5 text-xs"
                  aria-label="Invite friends via QR code or link"
                >
                  <Share2 size={14} aria-hidden="true" />
                  <QrCode size={13} aria-hidden="true" />
                  <span>Invite</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => navigate('/groups/new')}
                className="btn-primary min-h-9 gap-1.5 rounded-full px-3.5 py-1.5 text-xs"
                aria-label="New group"
              >
                <Plus size={15} aria-hidden="true" />
                <span>New group</span>
              </button>
            )}
          </div>
        }
      />

      <div className="page-content pt-3">
        <div
          className="segmented mb-4 grid-cols-2"
          role="tablist"
          aria-label="Friends and groups switcher"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'friends'}
            onClick={() => switchTab('friends')}
            className={`segmented-item flex items-center justify-center gap-1.5 ${
              activeTab === 'friends' ? 'segmented-item-active' : 'text-secondary'
            }`}
          >
            <Users size={14} aria-hidden="true" />
            <span>Friends</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'groups'}
            onClick={() => switchTab('groups')}
            className={`segmented-item flex items-center justify-center gap-1.5 ${
              activeTab === 'groups' ? 'segmented-item-active' : 'text-secondary'
            }`}
          >
            <Layers size={14} aria-hidden="true" />
            <span>Groups</span>
          </button>
        </div>

        {activeTab === 'friends' ? <FriendsPage embedded /> : <GroupsPage embedded />}
      </div>

      <Suspense
        fallback={
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
            <Spinner size={28} />
          </div>
        }
      >
        {showInviteModal && <ShareInviteModal onClose={() => setShowInviteModal(false)} />}
        {showInviteScanner && (
          <InviteQrScanner onScan={handleInviteScan} onClose={() => setShowInviteScanner(false)} />
        )}
      </Suspense>
    </div>
  );
}

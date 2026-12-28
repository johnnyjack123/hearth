import { useNavigate, useSearch } from '@tanstack/react-router';
import { BookMarked, KeyRound, Laptop, MessageSquare, Palette, Sparkles, UserRound } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs.tsx';
import { useT } from '@/lib/preferences.tsx';
import { OwnAppsSection } from '../devices/own-apps.tsx';
import { Page } from '../shell/page.tsx';
import { AccountPanel } from './account-panel.tsx';
import { AppearancePanel } from './appearance-panel.tsx';
import { ChatFeaturesPanel, OpenRouterRoutingSection } from './chat-features.tsx';
import { ChatTransferSection } from './chat-transfer.tsx';
import { DevicesPanel } from './devices-panel.tsx';
import { HostCheckSection } from './host-check.tsx';
import { MemoryPanel } from './memory-panel.tsx';
import { ProvidersPanel } from './providers-panel.tsx';
import { SkillsPanel } from './skills-panel.tsx';

/**
 * Tabs of the settings page, also used as the `?tab=` search parameter.
 */
export const SETTINGS_TABS = ['providers', 'chat', 'devices', 'memory', 'skills', 'appearance', 'account'] as const;

/**
 * One of {@link SETTINGS_TABS}.
 */
export type SettingsTab = (typeof SETTINGS_TABS)[number];

/**
 * Settings page (`/settings`) with tabs for API keys, chat features and
 * moving chats, paired devices, the memory, skills, appearance and account.
 *
 * @returns The settings page.
 */
export function SettingsPage() {
  const t = useT();
  const navigate = useNavigate();
  const { tab = 'providers' } = useSearch({ strict: false }) as { tab?: SettingsTab };

  return (
    <Page title={t('settings.title')}>
      <Tabs value={tab} onValueChange={(next) => void navigate({ to: '/settings', search: { tab: next as SettingsTab }, replace: true })}>
        <TabsList className="mb-8">
          <TabsTrigger value="providers">
            <KeyRound />
            {t('settings.tabProviders')}
          </TabsTrigger>
          <TabsTrigger value="chat">
            <MessageSquare />
            {t('settings.tabChat')}
          </TabsTrigger>
          <TabsTrigger value="devices">
            <Laptop />
            {t('settings.tabDevices')}
          </TabsTrigger>
          <TabsTrigger value="memory">
            <BookMarked />
            {t('settings.tabMemory')}
          </TabsTrigger>
          <TabsTrigger value="skills">
            <Sparkles />
            {t('settings.tabSkills')}
          </TabsTrigger>
          <TabsTrigger value="appearance">
            <Palette />
            {t('settings.tabAppearance')}
          </TabsTrigger>
          <TabsTrigger value="account">
            <UserRound />
            {t('settings.tabAccount')}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="providers">
          <div className="flex flex-col gap-10">
            <ProvidersPanel />
            <OpenRouterRoutingSection />
            <HostCheckSection />
          </div>
        </TabsContent>
        <TabsContent value="chat">
          <div className="flex flex-col gap-10">
            <ChatFeaturesPanel />
            <ChatTransferSection />
          </div>
        </TabsContent>
        <TabsContent value="devices">
          <div className="flex flex-col gap-10">
            <DevicesPanel />
            <OwnAppsSection />
          </div>
        </TabsContent>
        <TabsContent value="memory">
          <MemoryPanel />
        </TabsContent>
        <TabsContent value="skills">
          <SkillsPanel />
        </TabsContent>
        <TabsContent value="appearance">
          <AppearancePanel />
        </TabsContent>
        <TabsContent value="account">
          <AccountPanel />
        </TabsContent>
      </Tabs>
    </Page>
  );
}

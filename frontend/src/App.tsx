import { useCallback, useEffect, useState } from 'react'
import { BrowserRouter, Routes, Route } from 'react-router-dom'
import { seedDefaults, getAllReminders, updateReminder, getDB, triggerPushSync } from './db'
import { syncFromWorker, pullDbFromWorker } from './services/workerApi'
import HomePage from './pages/HomePage'
import NewReminderPage from './pages/NewReminderPage'
import SettingsPage from './pages/SettingsPage'
import AppLayout from './components/AppLayout'
import VoiceReminderModal from './components/VoiceReminderModal'

export default function App() {
  const [refreshKey, setRefreshKey] = useState(0)
  const [voiceModalOpen, setVoiceModalOpen] = useState(false)

  const doSync = useCallback(async () => {
    try {
      const { actions } = await syncFromWorker()
      if (!actions || actions.length === 0) return

      const all = await getAllReminders()
      let hasChanges = false

      for (const action of actions) {
        const r = all.find(x => x.id === action.reminderId)
        if (!r) continue

        if (action.type === 'done' && r.status !== 'done') {
          r.status = 'done'
          await updateReminder(r)
          hasChanges = true
        } else if (action.type === 'rescheduled') {
          r.nextPingAt = action.nextPingAt
          r.status = 'pending'
          r.attemptCount = 0
          r.callsStopped = false
          await updateReminder(r)
          hasChanges = true
        } else if (action.type === 'callsStopped' && !r.callsStopped) {
          r.callsStopped = true
          await updateReminder(r)
          hasChanges = true
        } else if (action.type === 'attemptIncremented') {
          r.attemptCount = action.attemptCount
          await updateReminder(r)
          hasChanges = true
        }
      }

      if (hasChanges) {
        setRefreshKey(k => k + 1)
      }
    } catch {
      // Worker not configured yet or offline
    }
  }, [])

  const pullAndSync = useCallback(async () => {
    try {
      const remoteDb = await pullDbFromWorker()
      if (remoteDb && remoteDb.reminders) {
        const db = await getDB()
        await db.clear('reminders')
        for (const r of remoteDb.reminders) {
          await db.put('reminders', r)
        }
        await db.clear('categories')
        for (const c of remoteDb.categories) {
          await db.put('categories', c)
        }
        await db.clear('settings')
        await db.put('settings', { ...remoteDb.settings, id: 'settings' } as never)
      } else {
        await seedDefaults()
        await triggerPushSync()
      }
    } catch {
      await seedDefaults()
    }
    setRefreshKey(k => k + 1)
    await doSync()
  }, [doSync])

  useEffect(() => {
    pullAndSync()

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        pullAndSync()
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => document.removeEventListener('visibilitychange', handleVisibility)
  }, [pullAndSync])

  return (
    <BrowserRouter>
      <AppLayout onOpenVoice={() => setVoiceModalOpen(true)}>
        <Routes>
          <Route
            path="/"
            element={<HomePage refreshKey={refreshKey} onOpenVoice={() => setVoiceModalOpen(true)} />}
          />
          <Route
            path="/new"
            element={
              <NewReminderPage
                onSaved={() => { setRefreshKey(k => k + 1) }}
                onOpenVoice={() => setVoiceModalOpen(true)}
              />
            }
          />
          <Route path="/settings" element={<SettingsPage />} />
        </Routes>
      </AppLayout>

      {voiceModalOpen && (
        <VoiceReminderModal
          onClose={() => setVoiceModalOpen(false)}
          onSaved={() => setRefreshKey(k => k + 1)}
        />
      )}
    </BrowserRouter>
  )
}

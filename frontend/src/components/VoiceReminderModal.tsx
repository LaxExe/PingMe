import { useEffect, useRef, useState } from 'react'
import { addReminder, getAllCategories, getSettings } from '../db'
import { parseVoiceReminder, scheduleReminder } from '../services/workerApi'
import { generateId } from '../services/timeUtils'
import { Category, ParsedVoiceReminder, RecurrenceRule, Reminder } from '../types'

interface VoiceReminderModalProps {
  onClose: () => void
  onSaved: () => void
}

type ModalStep = 'listening' | 'parsing' | 'confirm' | 'error'

export const MicIcon = ({ size = 20 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path>
    <path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>
    <line x1="12" y1="19" x2="12" y2="23"></line>
    <line x1="8" y1="23" x2="16" y2="23"></line>
  </svg>
)

function getSpeechRecognitionCtor(): any {
  const w = window as any
  return w.SpeechRecognition || w.webkitSpeechRecognition || null
}

function getMinDateTimeString(): string {
  const now = new Date()
  const tzOffset = now.getTimezoneOffset() * 60000
  return new Date(now.getTime() - tzOffset).toISOString().slice(0, 16)
}

export default function VoiceReminderModal({ onClose, onSaved }: VoiceReminderModalProps) {
  const [step, setStep] = useState<ModalStep>('listening')
  const [transcript, setTranscript] = useState('')
  const [interimTranscript, setInterimTranscript] = useState('')
  const [errorMsg, setErrorMsg] = useState('')
  const [speechSupported, setSpeechSupported] = useState(true)

  // Confirmation editable fields
  const [confirmationQuestion, setConfirmationQuestion] = useState('')
  const [text, setText] = useState('')
  const [scheduledAt, setScheduledAt] = useState('')
  const [recurrenceType, setRecurrenceType] = useState<'none' | 'daily' | 'weekly' | 'custom'>('none')
  const [customInterval, setCustomInterval] = useState('15')
  const [categoryId, setCategoryId] = useState('inbox')
  const [categories, setCategories] = useState<Category[]>([])
  const [isSaving, setIsSaving] = useState(false)

  const recognitionRef = useRef<any>(null)
  const finalTranscriptRef = useRef('')
  const categoriesRef = useRef<Category[]>([])
  const didSubmitRef = useRef(false)

  useEffect(() => {
    getAllCategories().then(cats => {
      setCategories(cats)
      categoriesRef.current = cats
    })
    startListening()
    return () => {
      stopRecognition()
    }
  }, [])

  function stopRecognition() {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.onend = null
        recognitionRef.current.onerror = null
        recognitionRef.current.onresult = null
        recognitionRef.current.stop()
      } catch {
        // ignore
      }
      recognitionRef.current = null
    }
  }

  function startListening() {
    stopRecognition()
    didSubmitRef.current = false
    finalTranscriptRef.current = ''
    setTranscript('')
    setInterimTranscript('')
    setErrorMsg('')
    setStep('listening')

    const SpeechRecognition = getSpeechRecognitionCtor()
    if (!SpeechRecognition) {
      setSpeechSupported(false)
      return
    }

    try {
      const recognition = new SpeechRecognition()
      recognition.lang = navigator.language || 'en-US'
      recognition.continuous = false
      recognition.interimResults = true
      recognition.maxAlternatives = 1

      recognition.onresult = (event: any) => {
        let finalStr = ''
        let interimStr = ''
        for (let i = 0; i < event.results.length; i++) {
          const res = event.results[i]
          if (res.isFinal) {
            finalStr += res[0].transcript
          } else {
            interimStr += res[0].transcript
          }
        }
        if (finalStr) {
          finalTranscriptRef.current = finalStr.trim()
          setTranscript(finalStr.trim())
        }
        setInterimTranscript(interimStr.trim())
      }

      recognition.onerror = (event: any) => {
        if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
          setErrorMsg('Microphone permission was denied. Please allow mic access or type your reminder below.')
          setSpeechSupported(false)
        } else if (event.error === 'no-speech') {
          setErrorMsg("Didn't catch anything. Tap Try Again or type what you want to be reminded of.")
          setStep('error')
        } else if (event.error !== 'aborted') {
          setErrorMsg(`Voice recognition error: ${event.error}`)
          setStep('error')
        }
      }

      recognition.onend = () => {
        const spoken = (finalTranscriptRef.current || '').trim()
        if (spoken && !didSubmitRef.current) {
          didSubmitRef.current = true
          handleParseTranscript(spoken)
        }
      }

      recognitionRef.current = recognition
      recognition.start()
    } catch (err: any) {
      setSpeechSupported(false)
      setErrorMsg(err?.message || 'Could not start voice recognition.')
    }
  }

  async function handleParseTranscript(spokenText: string) {
    const cleaned = spokenText.trim()
    if (!cleaned) return
    stopRecognition()
    didSubmitRef.current = true
    setStep('parsing')
    setErrorMsg('')

    try {
      const cats = categoriesRef.current.length > 0 ? categoriesRef.current : await getAllCategories()
      const parsed: ParsedVoiceReminder = await parseVoiceReminder(cleaned, cats)

      setText(parsed.text || cleaned)
      setScheduledAt(parsed.scheduledAtLocal || '')
      setConfirmationQuestion(
        parsed.confirmationQuestion ||
        `Set reminder "${parsed.text || cleaned}" for this time?`
      )

      if (parsed.recurrence === 'daily') {
        setRecurrenceType('daily')
      } else if (parsed.recurrence === 'weekly') {
        setRecurrenceType('weekly')
      } else if (typeof parsed.recurrence === 'number' && parsed.recurrence > 0) {
        setRecurrenceType('custom')
        setCustomInterval(String(parsed.recurrence))
      } else {
        setRecurrenceType('none')
      }

      const validCat = cats.find(c => c.id === parsed.categoryId)
      setCategoryId(validCat ? validCat.id : 'inbox')
      setStep('confirm')
    } catch (err: any) {
      console.error('Voice parse error:', err)
      setErrorMsg(err?.message || 'Failed to understand reminder. Please try again.')
      setStep('error')
    }
  }

  async function handleConfirmSave() {
    if (isSaving) return
    if (!text.trim()) {
      setErrorMsg('Please enter what the reminder should say.')
      return
    }
    if (!scheduledAt) {
      setErrorMsg('Please pick a date and time.')
      return
    }
    const ts = new Date(scheduledAt).getTime()
    if (isNaN(ts) || ts <= Date.now()) {
      setErrorMsg('Scheduled time must be in the future.')
      return
    }

    setIsSaving(true)
    setErrorMsg('')

    try {
      let finalRecurrence: RecurrenceRule = 'none'
      if (recurrenceType === 'daily') finalRecurrence = 'daily'
      else if (recurrenceType === 'weekly') finalRecurrence = 'weekly'
      else if (recurrenceType === 'custom') {
        const mins = parseInt(customInterval, 10)
        finalRecurrence = isNaN(mins) || mins <= 0 ? 'none' : mins
      }

      const reminder: Reminder = {
        id: generateId(),
        text: text.trim(),
        scheduledAt: ts,
        nextPingAt: ts,
        categoryId,
        recurrence: finalRecurrence,
        status: 'pending',
        isPersistent: categoryId === 'persistent',
        attemptCount: 0,
        callsStopped: false,
        createdAt: Date.now()
      }

      await addReminder(reminder)

      const settings = await getSettings()
      if (settings && settings.phoneNumber) {
        await scheduleReminder(reminder).catch(() => {})
      }

      onSaved()
      onClose()
    } catch (err) {
      console.error('Failed to save voice reminder:', err)
      setErrorMsg('Failed to save reminder. Please try again.')
    } finally {
      setIsSaving(false)
    }
  }

  const displayTranscript = transcript || interimTranscript

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0, 0, 0, 0.45)',
        backdropFilter: 'blur(6px)',
        WebkitBackdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        zIndex: 1100,
        animation: 'fadeIn 0.2s ease-out'
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: 'var(--color-bg)',
          border: '1px solid var(--color-border)',
          borderRadius: 'var(--radius-lg)',
          width: '100%',
          maxWidth: 460,
          maxHeight: '90dvh',
          overflowY: 'auto',
          padding: 24,
          display: 'flex',
          flexDirection: 'column',
          gap: 20,
          boxShadow: '0 24px 48px rgba(0,0,0,0.25)',
          animation: 'scaleUp 0.2s cubic-bezier(0.16, 1, 0.3, 1)'
        }}
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{
              width: 34,
              height: 34,
              borderRadius: '50%',
              background: 'var(--color-text)',
              color: 'var(--color-bg)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center'
            }}>
              <MicIcon size={17} />
            </div>
            <div>
              <h3 style={{ fontSize: 16, fontWeight: 700, lineHeight: 1.2 }}>Voice Reminder</h3>
              <p style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>
                {step === 'listening' && (speechSupported ? 'Listening… speak naturally' : 'Type what you want to schedule')}
                {step === 'parsing' && 'Understanding your reminder…'}
                {step === 'confirm' && 'Confirm reminder details'}
                {step === 'error' && 'Could not parse reminder'}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            style={{
              width: 32,
              height: 32,
              padding: 0,
              borderRadius: '50%',
              border: '1px solid var(--color-border)',
              background: 'transparent',
              fontSize: 16
            }}
            aria-label="Close"
          >
            ×
          </button>
        </div>

        {/* STEP 1: LISTENING */}
        {step === 'listening' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16, alignItems: 'center' }}>
            {speechSupported && (
              <div style={{ padding: '16px 0', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14 }}>
                <div className="voice-pulse-ring">
                  <div style={{
                    width: 68,
                    height: 68,
                    borderRadius: '50%',
                    background: 'var(--color-text)',
                    color: 'var(--color-bg)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center'
                  }}>
                    <MicIcon size={28} />
                  </div>
                </div>
                <p style={{ fontSize: 14, color: displayTranscript ? 'var(--color-text)' : 'var(--color-text-secondary)', textAlign: 'center', fontWeight: displayTranscript ? 600 : 400, minHeight: 22 }}>
                  {displayTranscript ? `"${displayTranscript}"` : 'Try: "Remind me to call the bank at 6 o\'clock on Tuesday"'}
                </p>
              </div>
            )}

            {/* Editable / Fallback text input */}
            <div style={{ width: '100%', display: 'flex', gap: 8 }}>
              <input
                value={transcript || interimTranscript}
                onChange={e => {
                  stopRecognition()
                  setTranscript(e.target.value)
                  setInterimTranscript('')
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter' && (transcript || interimTranscript).trim()) {
                    handleParseTranscript(transcript || interimTranscript)
                  }
                }}
                placeholder="Or type it here (e.g. Call mom Tuesday at 6pm)"
                style={{ flex: 1 }}
              />
              <button
                className="primary"
                disabled={!(transcript || interimTranscript).trim()}
                onClick={() => handleParseTranscript(transcript || interimTranscript)}
                style={{
                  flexShrink: 0,
                  opacity: !(transcript || interimTranscript).trim() ? 0.5 : 1
                }}
              >
                Next
              </button>
            </div>
          </div>
        )}

        {/* STEP 2: PARSING */}
        {step === 'parsing' && (
          <div style={{ padding: '28px 12px', textAlign: 'center', display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ fontSize: 15, fontWeight: 600 }}>"{transcript}"</div>
            <div style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>Parsing date, time, and message…</div>
          </div>
        )}

        {/* STEP 3: CONFIRM */}
        {step === 'confirm' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{
              padding: '12px 14px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--color-bg-secondary)',
              border: '1px solid var(--color-border)',
              fontSize: 14,
              fontWeight: 600,
              lineHeight: 1.45
            }}>
              {confirmationQuestion}
            </div>

            <div>
              <label style={{ fontSize: 11, fontWeight: 700, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                What should the reminder say?
              </label>
              <textarea
                value={text}
                onChange={e => setText(e.target.value)}
                rows={2}
                style={{ resize: 'none' }}
              />
            </div>

            <div>
              <label style={{ fontSize: 11, fontWeight: 700, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Call Time
              </label>
              <input
                type="datetime-local"
                value={scheduledAt}
                min={getMinDateTimeString()}
                onChange={e => setScheduledAt(e.target.value)}
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div>
                <label style={{ fontSize: 11, fontWeight: 700, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Repeat
                </label>
                <select
                  value={recurrenceType}
                  onChange={e => setRecurrenceType(e.target.value as any)}
                >
                  <option value="none">Once</option>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="custom">Custom (mins)</option>
                </select>
              </div>
              <div>
                <label style={{ fontSize: 11, fontWeight: 700, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Category
                </label>
                <select
                  value={categoryId}
                  onChange={e => setCategoryId(e.target.value)}
                >
                  {categories.map(cat => (
                    <option key={cat.id} value={cat.id}>{cat.name}</option>
                  ))}
                </select>
              </div>
            </div>

            {recurrenceType === 'custom' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>Every</span>
                <input
                  type="number"
                  min="1"
                  value={customInterval}
                  onChange={e => setCustomInterval(e.target.value)}
                  style={{ width: 84 }}
                />
                <span style={{ fontSize: 13, fontWeight: 600 }}>minutes</span>
              </div>
            )}

            {errorMsg && (
              <div style={{ fontSize: 12, color: 'var(--color-danger)', fontWeight: 600 }}>{errorMsg}</div>
            )}

            <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
              <button
                onClick={startListening}
                style={{ flex: 1, padding: '12px', fontWeight: 600 }}
              >
                Speak Again
              </button>
              <button
                onClick={handleConfirmSave}
                disabled={isSaving}
                className="primary"
                style={{ flex: 2, padding: '12px', fontWeight: 700, opacity: isSaving ? 0.7 : 1 }}
              >
                {isSaving ? 'Scheduling…' : 'Confirm & Set'}
              </button>
            </div>
          </div>
        )}

        {/* STEP 4: ERROR */}
        {step === 'error' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ fontSize: 13, color: 'var(--color-danger)', fontWeight: 500, lineHeight: 1.5 }}>
              {errorMsg}
            </div>
            <div style={{ display: 'flex', gap: 10 }}>
              <button onClick={onClose} style={{ flex: 1, padding: '12px' }}>Cancel</button>
              <button onClick={startListening} className="primary" style={{ flex: 2, padding: '12px', fontWeight: 700 }}>
                Try Again
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

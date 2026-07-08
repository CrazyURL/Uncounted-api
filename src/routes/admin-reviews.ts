// ── Admin Reviews API ─────────────────────────────────────────────────
// BM v10 검수 대기열 + 검수 상태 전환
//
// 마이그레이션 052: sessions 테이블의 review_status / *_status 컬럼 사용
//
// 라우트:
//   GET  /api/admin/reviews                — 검수 대기열 + 상태별 카운트
//   POST /api/admin/reviews/:sessionId    — review_status 전환 (in_review/approved/rejected/needs_revision)
//   GET  /api/admin/sessions/:sessionId   — 단일 세션 상세 (검수용)

import { Hono } from 'hono'
import { supabaseAdmin, fetchAllPaginated } from '../lib/supabase.js'
import { authMiddleware, adminMiddleware, getBody } from '../lib/middleware.js'
import { formatDisplayTitle } from '../lib/displayTitle.js'
import { checkSessionAutoApproval } from '../lib/piiRisk.js'
import {
  buildRunningOrClause,
  distinctSessionIds,
  countCandidatesBySession,
  pipelineComplete,
  REVIEW_TRANSITION_SELECT,
  PIPELINE_FAILED_OR,
  resolveProcessFilter,
  PROCESS_DONE_FILTERS,
} from './admin-reviews-helpers.js'
import { applyDatasetEligibility } from '../services/export/applyDatasetEligibility.js'

const adminReviews = new Hono()

adminReviews.use('/*', authMiddleware)
adminReviews.use('/*', adminMiddleware)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function isUuid(s: string): boolean { return UUID_RE.test(s) }

// 검수 상태 5단계 상태머신
const VALID_REVIEW = new Set([
  'pending',
  'in_review',
  'approved',
  'rejected',
  'needs_revision',
])

// pipelineComplete / PIPELINE_STATUS_COLUMNS / REVIEW_TRANSITION_SELECT 는
// admin-reviews-helpers.ts 에서 단일 출처로 관리(SELECT↔검사 컬럼 드리프트 방지).

function isAllowedTransition(from: string, to: string, isPipelineComplete: boolean): boolean {
  // pending → in_review (파이프라인 완료 시만)
  if (from === 'pending' && to === 'in_review') return isPipelineComplete
  // in_review → approved | rejected | needs_revision
  if (from === 'in_review') return ['approved', 'rejected', 'needs_revision'].includes(to)
  // needs_revision → in_review (수정 후 재검수)
  if (from === 'needs_revision' && to === 'in_review') return true
  // approved / rejected 는 변경 X
  return false
}

function deriveGrade(score: number | null): 'A' | 'B' | 'C' | null {
  if (score == null) return null
  if (score >= 80) return 'A'
  if (score >= 50) return 'B'
  return 'C'
}

// users_profile.gender(한국어 남성/여성) → session_speakers.speaker_gender 포맷(영문 male/female).
// self 화자는 librosa 추정 대신 이 확정값을 쓰되, 화면이 기대하는 영문 포맷으로 맞춘다.
function koGenderToEn(g: string | null | undefined): string | null {
  if (g === '남성') return 'male'
  if (g === '여성') return 'female'
  return null
}

// ── GET /api/admin/reviews ──────────────────────────────────────────
adminReviews.get('/reviews', async (c) => {
  const url = new URL(c.req.url)
  const reviewStatus = url.searchParams.get('review_status') ?? undefined
  const qualityLow = url.searchParams.get('quality_low') === '1'
  const pipelineFailed = url.searchParams.get('pipeline_failed') === '1'
  const piiFlag = url.searchParams.get('pii_flag') === '1'
  const qualityGradeMin = url.searchParams.get('quality_grade_min') ?? undefined
  const search = url.searchParams.get('q') ?? undefined
  const page = Math.max(1, parseInt(url.searchParams.get('page') ?? '1', 10) || 1)
  const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') ?? '50', 10) || 50))
  const offset = (page - 1) * limit
  const pipelineState = url.searchParams.get('pipeline_state') ?? undefined
  const sortBy = url.searchParams.get('sort_by')
  const sortDir = url.searchParams.get('sort_dir') ?? 'desc'
  const colMap: Record<string, string> = { date: 'date', duration: 'duration' }
  const orderCol = sortBy && colMap[sortBy] ? colMap[sortBy] : 'consented_at'
  const ascending = sortDir === 'asc'

  // ── 신규(read-only) 필터: process_status(단일) + label_missing(독립 bool) ──
  // 3그룹 필터 UI(처리/검수/플래그)용. 기존 pipeline_state / pipeline_failed 는 그대로 지원(레거시 shim).
  // process_status 는 기존 내부 분기로 매핑하고, 'done' 만 신규 WHERE 절을 추가한다:
  //   pending→idle · processing→running · stopped→waiting · failed→pipeline_failed · done→전 단계 terminal
  // label_missing 은 pipeline_state='label_skipped' 와 동일 조건이되 process_status 와 조합 가능한 독립 플래그.
  // write/migration/DB enum rename 없음 — 순수 read 필터 확장.
  const processStatus = url.searchParams.get('process_status') ?? undefined
  const labelMissing = url.searchParams.get('label_missing') === '1'
  const {
    pipelineState: effectivePipelineState,
    pipelineFailed: effectivePipelineFailed,
    processDone,
  } = resolveProcessFilter({ processStatus, pipelineState, pipelineFailed })

  // pii_flag 필터(PII-1A): "AI 판단 애매" 후보(needs_human_decision + pending)가 있는 세션.
  // pii_intervals 는 PII-3/4 가 채우는 최종 구간이라 현재 전부 빈값 → 항상 0건이던 문제를 후보 기반으로 교체.
  // auto_confirmed / auto_rejected 는 관리자 검수 대상이 아니므로 필터에 포함하지 않는다.
  let piiSessionIds: string[] | null = null
  if (piiFlag) {
    // db-max-rows(1000) 캡 우회 — PII 후보 보유 세션이 1000 초과면 필터 목록이 잘려 일부
    //   PII 세션이 누락된다. fetchAllPaginated(PK id 정렬)로 전량 수집. 실패 시 log+빈배열.
    let piiRows: Array<{ session_id: string }> = []
    try {
      piiRows = await fetchAllPaginated<{ session_id: string }>(() =>
        supabaseAdmin
          .from('pii_candidates')
          .select('session_id')
          .eq('confidence_tier', 'needs_human_decision')
          .eq('status', 'pending')
          .order('id', { ascending: true }),
      )
    } catch (e) {
      console.error('[admin-reviews] piiFlag filter query error:', e)
    }
    piiSessionIds = distinctSessionIds(piiRows)
    if (piiSessionIds.length === 0) {
      return c.json({
        data: {
          sessions: [], total: 0, filteredDurationSec: 0,
          pendingCount: 0, inReviewCount: 0, approvedCount: 0, rejectedCount: 0, needsRevisionCount: 0,
        },
      })
    }
  }

  // quality_grade_min=C 필터: quality_grade='C' 발화가 존재하는 세션 ID 선조회
  let qualitySessionIds: string[] | null = null
  if (qualityGradeMin === 'C') {
    // db-max-rows(1000) 캡 우회 — grade=C 발화가 1000 초과면 필터 세션 목록이 잘린다.
    //   fetchAllPaginated(PK id 정렬)로 전량 수집. 실패 시 log+빈배열.
    let qualRows: Array<Record<string, unknown>> = []
    try {
      qualRows = await fetchAllPaginated<Record<string, unknown>>(() =>
        supabaseAdmin
          .from('utterances')
          .select('session_id')
          .or('quality_grade.eq.C,and(quality_grade.is.null,quality_score.lt.50)')
          .order('id', { ascending: true }),
      )
    } catch (e) {
      console.error('[admin-reviews] qualityGradeMin filter query error:', e)
    }
    qualitySessionIds = [...new Set(qualRows.map((r) => r.session_id as string))]
    if (qualitySessionIds.length === 0) {
      return c.json({
        data: {
          sessions: [], total: 0, filteredDurationSec: 0,
          pendingCount: 0, inReviewCount: 0, approvedCount: 0, rejectedCount: 0, needsRevisionCount: 0,
        },
      })
    }
  }

  let query = supabaseAdmin
    .from('sessions')
    .select(
      'id, user_id, pid, peer_id, session_seq, date, duration, consent_status, consented_at, ' +
        'gpu_upload_status, gpu_uploaded_at, gpu_last_error, gpu_retry_count, raw_audio_url, ' +
        'stt_status, stt_at, diarize_status, diarize_at, ' +
        'gpu_pii_status, gpu_pii_at, auto_label_status, label_at, quality_status, quality_at, review_status, utterance_count',
      { count: 'exact' },
    )
    .order(orderCol, { ascending, nullsFirst: false })
    .range(offset, offset + limit - 1)

  if (reviewStatus && VALID_REVIEW.has(reviewStatus)) {
    query = query.eq('review_status', reviewStatus)
  }
  if (qualityLow) {
    query = query.eq('quality_status', 'failed')
  }
  if (effectivePipelineFailed) {
    query = query.or(PIPELINE_FAILED_OR)
  }
  if (effectivePipelineState === 'idle') {
    // nullable 컬럼(DEFAULT 'pending' 이지만 NOT NULL 없음)은 is.null 포함 — auto_label_status만 NOT NULL(migration 070)
    query = query
      .or('gpu_upload_status.is.null,gpu_upload_status.eq.pending')
      .or('stt_status.is.null,stt_status.eq.pending')
      .or('diarize_status.is.null,diarize_status.eq.pending')
      .or('gpu_pii_status.is.null,gpu_pii_status.eq.pending')
      .eq('auto_label_status', 'pending')
      .or('quality_status.is.null,quality_status.eq.pending')
  } else if (effectivePipelineState === 'running') {
    const threshold = new Date(Date.now() - 30 * 60 * 1000).toISOString()
    query = query.or(buildRunningOrClause(threshold))
  } else if (effectivePipelineState === 'label_skipped') {
    query = query.eq('auto_label_status', 'skipped')
  } else if (effectivePipelineState === 'waiting') {
    // 일부 단계 완료, 실행 중 없음, 미완료 단계 존재 (파이프라인 정체 세션)
    const stageNotActive = (col: string) =>
      `${col}.is.null,and(${col}.neq.running,${col}.neq.failed)`
    query = query
      .or(stageNotActive('gpu_upload_status'))
      .or(stageNotActive('stt_status'))
      .or(stageNotActive('diarize_status'))
      .or(stageNotActive('gpu_pii_status'))
      .or(stageNotActive('auto_label_status'))
      .or(stageNotActive('quality_status'))
    // 적어도 하나의 단계는 완료(done/skipped)
    query = query.or(
      'gpu_upload_status.in.(done,skipped),stt_status.in.(done,skipped),' +
        'diarize_status.in.(done,skipped),gpu_pii_status.in.(done,skipped),' +
        'auto_label_status.in.(done,skipped),quality_status.in.(done,skipped)',
    )
    // 적어도 하나의 단계는 미완료(pending/null)
    query = query.or(
      'gpu_upload_status.is.null,gpu_upload_status.eq.pending,' +
        'stt_status.is.null,stt_status.eq.pending,' +
        'diarize_status.is.null,diarize_status.eq.pending,' +
        'gpu_pii_status.is.null,gpu_pii_status.eq.pending,' +
        'auto_label_status.is.null,auto_label_status.eq.pending,' +
        'quality_status.is.null,quality_status.eq.pending',
    )
  } else if (effectivePipelineState === 'stuck') {
    // 단계가 running 중이나 이전 단계 완료 후 30분 초과 (처리 병목)
    const threshold = new Date(Date.now() - 30 * 60 * 1000).toISOString()
    query = query.or(
      `and(stt_status.eq.running,gpu_uploaded_at.lt.${threshold}),` +
        `and(diarize_status.eq.running,stt_at.lt.${threshold}),` +
        `and(gpu_pii_status.eq.running,diarize_at.lt.${threshold}),` +
        `and(auto_label_status.eq.running,gpu_pii_at.lt.${threshold}),` +
        `and(quality_status.eq.running,label_at.lt.${threshold})`,
    )
  }
  if (processDone) {
    // process_status=done — "데이터 처리 완료": 핵심 단계 done + auto_label done/skipped (§15).
    // PROCESS_DONE_FILTERS 단일출처(.eq/.in 체인=AND).
    for (const f of PROCESS_DONE_FILTERS) {
      query = f.op === 'in' ? query.in(f.col, [...f.value]) : query.eq(f.col, f.value)
    }
  }
  if (labelMissing) {
    // 라벨링 누락(독립 플래그) — auto_label_status='skipped'. process_status 와 AND 조합 가능.
    query = query.eq('auto_label_status', 'skipped')
  }
  if (piiSessionIds !== null) {
    query = query.in('id', piiSessionIds)
  }
  if (qualitySessionIds !== null) {
    query = query.in('id', qualitySessionIds)
  }
  if (search) {
    query = query.or(`title.ilike.%${search}%,id.ilike.${search}%${isUuid(search) ? `,user_id.eq.${search}` : ''}`)
  }

  const { data, error, count } = await query
  if (error) {
    return c.json({ error: error.message }, 500)
  }

  // 상태별 카운트 (5개 batch query)
  const counts = await Promise.all(
    ['pending', 'in_review', 'approved', 'rejected', 'needs_revision'].map((s) =>
      supabaseAdmin
        .from('sessions')
        .select('id', { count: 'exact', head: true })
        .eq('review_status', s),
    ),
  )

  // 현재 필터에 맞는 sessions 의 duration 전체 합산 (페이지네이션 무관)
  let filteredDurationSec = 0
  {
    let durQuery = supabaseAdmin.from('sessions').select('duration')
    if (reviewStatus && VALID_REVIEW.has(reviewStatus)) {
      durQuery = durQuery.eq('review_status', reviewStatus)
    }
    if (qualityLow) {
      durQuery = durQuery.eq('quality_status', 'failed')
    }
    if (effectivePipelineFailed) {
      durQuery = durQuery.or(PIPELINE_FAILED_OR)
    }
    // process_status=done / label_missing 은 단순 .eq/.in 절이라 duration 합산에도 반영(정확).
    // (idle/running/waiting/stuck 의 .or 블록은 기존부터 duration 미반영 — 본 PR 범위 밖.)
    if (processDone) {
      for (const f of PROCESS_DONE_FILTERS) {
        durQuery = f.op === 'in' ? durQuery.in(f.col, [...f.value]) : durQuery.eq(f.col, f.value)
      }
    }
    if (labelMissing) {
      durQuery = durQuery.eq('auto_label_status', 'skipped')
    }
    if (piiSessionIds !== null) {
      durQuery = durQuery.in('id', piiSessionIds)
    }
    if (qualitySessionIds !== null) {
      durQuery = durQuery.in('id', qualitySessionIds)
    }
    if (search) {
      durQuery = durQuery.or(`title.ilike.%${search}%,id.ilike.${search}%${isUuid(search) ? `,user_id.eq.${search}` : ''}`)
    }
    const { data: durRows } = await durQuery
    filteredDurationSec = (durRows ?? []).reduce(
      (sum, row) => sum + ((row as { duration?: number }).duration ?? 0),
      0,
    )
  }

  // DB → API 키 매핑: gpu_upload_status → upload_status, gpu_pii_status → pii_status
  const rows = (data ?? []) as unknown as Array<Record<string, unknown>>
  const sessionIds = rows.map((r) => r.id as string)

  // 발화 배치 조회 — pii/quality/speakers 집계용
  // PII-1A: pii_flag/pii_count 는 needs_human_decision 후보 기준(아래에서 채움).
  let piiNeedsReviewBySession = new Map<string, number>()
  const gradeBySession = new Map<string, 'A' | 'B' | 'C' | null>()
  const qualityScoreSumBySession = new Map<string, number>()
  const qualityScoreCountBySession = new Map<string, number>()
  const snrDbSumBySession = new Map<string, number>()
  const snrDbCountBySession = new Map<string, number>()
  const speechRatioSumBySession = new Map<string, number>()
  const speechRatioCountBySession = new Map<string, number>()
  type PiiSample = { startSec: number; endSec: number; maskType: string | null; piiType: string | null }
  const piiSamplesBySession = new Map<string, PiiSample[]>()
  type SpeakerInfo = {
    speaker_label: string
    speaker_role: string | null
    speaker_gender: string | null
    speaker_voice_age_range: string | null
    speaker_speech_age_range: string | null
    speaker_relation: string | null
    speaker_accent_group: string | null
    speaker_region_group: string | null
    utterance_count: number
    total_duration_sec: number
  }
  const speakersBySession = new Map<string, SpeakerInfo[]>()
  const utteranceCountBySpeaker = new Map<string, number>()
  const durationSecBySpeaker = new Map<string, number>()

  if (sessionIds.length > 0) {
    // PII-1A: 표시 중인 세션들의 needs_human_decision + pending 후보 수 집계 → pii_flag/pii_count.
    // ⚠️ Supabase db-max-rows(1000) 캡: `.in('session_id', 페이지 세션들)` 대량 조회는 .limit 를
    //   크게 줘도 서버가 1000행에서 자른다. 페이지의 발화 합이 1000 을 넘으면 뒤쪽 세션이 0행으로
    //   잡혀 품질/화자/PII 가 "미집계"로 오표시된다(2026-07-07 GPU 진단: 종일 50세션 8000발화 →
    //   6세션만 집계, 44세션 미집계). fetchAllPaginated(PK id 정렬)로 전량 수집해 해소.
    //   실패 시 log + 빈배열(페이지 무중단, 기존 resilient 동작 보존).
    let piiCandRows: Array<{ session_id: string }> = []
    try {
      piiCandRows = await fetchAllPaginated<{ session_id: string }>(() =>
        supabaseAdmin
          .from('pii_candidates')
          .select('session_id')
          .eq('confidence_tier', 'needs_human_decision')
          .eq('status', 'pending')
          .in('session_id', sessionIds)
          .order('id', { ascending: true }),
      )
    } catch (e) {
      console.error('[admin-reviews] pii_candidates paginated query error:', e)
    }
    piiNeedsReviewBySession = countCandidatesBySession(piiCandRows)

    let uttRows: Array<Record<string, unknown>> = []
    try {
      uttRows = await fetchAllPaginated<Record<string, unknown>>(() =>
        supabaseAdmin
          .from('utterances')
          .select(
            'session_id, quality_grade, pii_intervals, quality_score, snr_db, speech_ratio, speaker_id, duration_sec',
          )
          .in('session_id', sessionIds)
          .order('id', { ascending: true }),
      )
    } catch (e) {
      console.error('[admin-reviews] utterances paginated query error:', e)
    }

    for (const utt of uttRows) {
      const row = utt as Record<string, unknown>
      const sid = row.session_id as string

      const piiIntervals = row.pii_intervals as unknown[]
      if (Array.isArray(piiIntervals) && piiIntervals.length > 0) {
        const samples = piiSamplesBySession.get(sid) ?? []
        if (samples.length < 5) {
          for (const iv of piiIntervals) {
            if (samples.length >= 5) break
            const ivRow = iv as Record<string, unknown>
            samples.push({
              startSec: ivRow.startSec as number,
              endSec: ivRow.endSec as number,
              maskType: (ivRow.maskType as string | null) ?? null,
              piiType: (ivRow.piiType as string | null) ?? null,
            })
          }
          piiSamplesBySession.set(sid, samples)
        }
      }

      const g = (row.quality_grade as 'A' | 'B' | 'C' | null) ?? deriveGrade(row.quality_score as number | null)
      if (g) {
        const prev = gradeBySession.get(sid) ?? null
        if (prev === null || (prev === 'A' && (g === 'B' || g === 'C')) || (prev === 'B' && g === 'C')) {
          gradeBySession.set(sid, g)
        }
      }

      const qs = row.quality_score as number | null
      if (qs != null) {
        qualityScoreSumBySession.set(sid, (qualityScoreSumBySession.get(sid) ?? 0) + qs)
        qualityScoreCountBySession.set(sid, (qualityScoreCountBySession.get(sid) ?? 0) + 1)
      }
      const snr = row.snr_db as number | null
      if (snr != null) {
        snrDbSumBySession.set(sid, (snrDbSumBySession.get(sid) ?? 0) + snr)
        snrDbCountBySession.set(sid, (snrDbCountBySession.get(sid) ?? 0) + 1)
      }
      const sr = row.speech_ratio as number | null
      if (sr != null) {
        speechRatioSumBySession.set(sid, (speechRatioSumBySession.get(sid) ?? 0) + sr)
        speechRatioCountBySession.set(sid, (speechRatioCountBySession.get(sid) ?? 0) + 1)
      }

      const spLabel = row.speaker_id as string | null
      if (spLabel) {
        const key = `${sid}-${spLabel}`
        utteranceCountBySpeaker.set(key, (utteranceCountBySpeaker.get(key) ?? 0) + 1)
        const dur = row.duration_sec as number | null
        durationSecBySpeaker.set(key, (durationSecBySpeaker.get(key) ?? 0) + (dur ?? 0))
      }
    }

    for (const sid of sessionIds) {
      if (!gradeBySession.has(sid)) gradeBySession.set(sid, null)
    }

    const sessionPidMap = new Map<string, string>()
    for (const r of rows) {
      const pid = r.pid as string | null
      if (pid) sessionPidMap.set(r.id as string, pid)
    }

    // ★관계 정본 = peer(연락처) 단위 1개. sessions.peer_id → peers.relationship 을 counterparty(other)
    //   화자에 표시(export-builder 와 동일 정본). per-call session_speakers.speaker_relation 은 통화마다
    //   흔들리므로 통일값으로 대체, peer 미확정(UNKNOWN/부재) 시 per-call 폴백. 배치 1쿼리(PK 인덱스)로
    //   성능 격리 — 화면 로드마다 무거운 조인/연산 없이 인덱스 lookup 만.
    const peerIdBySession = new Map<string, string>()
    for (const r of rows) {
      const peerId = r.peer_id as string | null
      if (peerId) peerIdBySession.set(r.id as string, peerId)
    }
    const peerRelByPid = new Map<string, string>()
    // 상대(other) 화자 demographics 정본 = peer **자가신고**(동의 시 입력, gender_source='peer_stated').
    //   self↔users_profile 와 대칭 — per-call librosa(통화마다 흔들림) 대신 peer 단위 1값으로 통일.
    //   GPU 추론(relation_derived)은 자가신고가 아니므로 **제외**(정직성: 추론값을 자가신고처럼
    //   보여주지 않음 — 신뢰도 트랙 별도). 자가신고 peer 가 생기면 자동 반영.
    const peerDemoByPid = new Map<
      string,
      {
        gender: string | null
        voice_age_range: string | null
        speech_age_range: string | null
        accent_group: string | null
        region_group: string | null
      }
    >()
    const uniquePeerIds = [...new Set(peerIdBySession.values())]
    if (uniquePeerIds.length > 0) {
      const { data: peerRows } = await supabaseAdmin
        .from('peers')
        .select(
          'id, relationship, gender, voice_age_range, speech_age_range, accent_group, region_group, override_locked',
        )
        .in('id', uniquePeerIds)
      for (const p of peerRows ?? []) {
        const pr = p as Record<string, unknown>
        const rel = pr.relationship as string | null
        if (typeof rel === 'string' && rel.trim().length > 0 && rel !== 'UNKNOWN') {
          peerRelByPid.set(pr.id as string, rel.trim())
        }
        // override_locked=true = 권위 정본(peer 자가신고 'peer_stated' 또는 admin 수동확정
        //   'human_locked' 둘 다 잠금). GPU 추론(relation_derived, locked=false)은 제외.
        if (pr.override_locked === true) {
          peerDemoByPid.set(pr.id as string, {
            gender: pr.gender as string | null,
            voice_age_range: pr.voice_age_range as string | null, // 088: 나이=voice_age_range 슬롯
            speech_age_range: pr.speech_age_range as string | null,
            accent_group: pr.accent_group as string | null,
            region_group: pr.region_group as string | null,
          })
        }
      }
    }

    const uniquePids = [...new Set(sessionPidMap.values())]
    const profileByPid = new Map<string, { accent_group: string | null; region_group: string | null; gender: string | null; age_band: string | null }>()
    if (uniquePids.length > 0) {
      const { data: profileRows } = await supabaseAdmin
        .from('users_profile')
        .select('pid, accent_group, region_group, gender, age_band')
        .in('pid', uniquePids)
      for (const p of profileRows ?? []) {
        const pr = p as Record<string, unknown>
        profileByPid.set(pr.pid as string, {
          accent_group: pr.accent_group as string | null,
          region_group: pr.region_group as string | null,
          gender: pr.gender as string | null,
          age_band: pr.age_band as string | null,
        })
      }
    }

    // db-max-rows(1000) 캡 우회 — 페이지 화자수가 1000 넘을 수 있어 전량 페이지네이션(PK id 정렬).
    let spRows: Array<Record<string, unknown>> = []
    try {
      spRows = await fetchAllPaginated<Record<string, unknown>>(() =>
        supabaseAdmin
          .from('session_speakers')
          .select(
            'session_id, speaker_label, speaker_role, speaker_gender, speaker_voice_age_range, speaker_speech_age_range, speaker_relation',
          )
          .in('session_id', sessionIds)
          .order('id', { ascending: true }),
      )
    } catch (spError) {
      console.error('[admin-reviews] session_speakers query error:', spError)
    }
    for (const sp of spRows) {
      const spRow = sp as Record<string, unknown>
      const sid = spRow.session_id as string
      const arr = speakersBySession.get(sid) ?? []
      const spLabelVal = spRow.speaker_label as string
      const spRoleVal = spRow.speaker_role as string | null
      const speakerKey = `${sid}-${spLabelVal}`
      const sessionPid = sessionPidMap.get(sid)
      const profile = spRoleVal === 'self' && sessionPid ? profileByPid.get(sessionPid) : undefined
      // other(상대) = peer 자가신고/수동확정(override_locked) 정본. self↔users_profile 와 대칭 —
      //   per-call librosa(통화마다 흔들림) 대신 peer 단위 1값으로 통일. 미확정 peer 는 audio 폴백.
      const peerDemo = spRoleVal === 'other' ? peerDemoByPid.get(peerIdBySession.get(sid) ?? '') : undefined
      const audioGender = spRow.speaker_gender as string | null
      const audioVoiceAge = spRow.speaker_voice_age_range as string | null
      const audioSpeechAge = spRow.speaker_speech_age_range as string | null
      arr.push({
        speaker_label: spLabelVal,
        speaker_role: spRoleVal,
        // self = users_profile 확정값, other = peer 확정값(override_locked) 우선, 없으면 audio 폴백.
        //   gender 는 영문 포맷 변환(koGenderToEn). GPU 추론값(미잠금)은 자가신고처럼 쓰지 않음.
        speaker_gender:
          spRoleVal === 'self'
            ? (koGenderToEn(profile?.gender) ?? audioGender ?? null)
            : (koGenderToEn(peerDemo?.gender) ?? audioGender ?? null),
        speaker_voice_age_range:
          spRoleVal === 'self'
            ? (profile?.age_band ?? audioVoiceAge ?? null)
            : (peerDemo?.voice_age_range ?? audioVoiceAge ?? null),
        // 말투연령: self=프로필 나이(per-call speech_age 모델은 가중치 미로드=랜덤이라 무의미).
        //   other=peer 확정 speech_age 또는 확정 나이, 미확정이면 per-call. 둘 다 랜덤 폴백 최소화.
        speaker_speech_age_range:
          spRoleVal === 'self'
            ? (profile?.age_band ?? null)
            : (peerDemo?.speech_age_range ?? peerDemo?.voice_age_range ?? audioSpeechAge ?? null),
        // ★관계 = peer(연락처) 단위 통일값(peers.relationship)만 사용. per-call
        //   session_speakers.speaker_relation 은 통화마다 GPU가 따로 추정해 흔들리므로 표시에
        //   쓰지 않는다(전제: 관계는 peer 단위 1값이어야 정상). 통일값이 없으면(peer 미링크 또는
        //   relationship=UNKNOWN) null=미확정 표시 — per-call 노이즈로 폴백하지 않는다.
        //   self 는 상대 관계 개념이 없어 항상 null.
        speaker_relation:
          spRoleVal === 'other'
            ? (peerRelByPid.get(peerIdBySession.get(sid) ?? '') ?? null)
            : null,
        speaker_accent_group:
          spRoleVal === 'self' ? (profile?.accent_group ?? null) : (peerDemo?.accent_group ?? null),
        speaker_region_group:
          spRoleVal === 'self' ? (profile?.region_group ?? null) : (peerDemo?.region_group ?? null),
        utterance_count: utteranceCountBySpeaker.get(speakerKey) ?? 0,
        total_duration_sec: Math.round((durationSecBySpeaker.get(speakerKey) ?? 0) * 10) / 10,
      })
      speakersBySession.set(sid, arr)
    }
  }

  const sessions = rows.map((row) => {
    const sid = row.id as string
    // PII-1A: pii_flag/pii_count 는 needs_human_decision 후보 기준 (pii_intervals 아님 — 후속 PII-3/4).
    const piiCount = piiNeedsReviewBySession.get(sid) ?? 0

    const qsCount = qualityScoreCountBySession.get(sid) ?? 0
    const snrCount = snrDbCountBySession.get(sid) ?? 0
    const srCount = speechRatioCountBySession.get(sid) ?? 0

    return {
      id: sid,
      user_id: row.user_id as string,
      title: formatDisplayTitle(
        (row.session_seq as number | null) ?? null,
        (row.date as string | null) ?? null,
        (row.duration as number | null) ?? null,
      ),
      date: row.date as string,
      duration_seconds: (row.duration as number) ?? 0,
      consent_status: row.consent_status as string,
      consented_at: (row.consented_at as string) ?? null,
      upload_status: (row.gpu_upload_status as string) ?? 'pending',
      uploaded_at: (row.gpu_uploaded_at as string) ?? null,
      upload_error_message: (row.gpu_last_error as string | null) ?? null,
      upload_retry_count: (row.gpu_retry_count as number | null) ?? null,
      raw_audio_url_present: row.raw_audio_url != null,
      stt_status: (row.stt_status as string) ?? 'pending',
      stt_at: (row.stt_at as string) ?? null,
      diarize_status: (row.diarize_status as string) ?? 'pending',
      diarize_at: (row.diarize_at as string) ?? null,
      pii_status: (row.gpu_pii_status as string) ?? 'pending',
      pii_at: (row.gpu_pii_at as string) ?? null,
      auto_label_status: (row.auto_label_status as string) ?? 'pending',
      label_at: (row.label_at as string) ?? null,
      quality_status: (row.quality_status as string) ?? 'pending',
      quality_at: (row.quality_at as string) ?? null,
      review_status: (row.review_status as string) ?? 'pending',
      pii_flag: piiCount > 0,
      pii_count: piiCount,
      quality_grade_min: gradeBySession.get(sid) ?? null,
      quality_score_avg: qsCount > 0 ? Math.round((qualityScoreSumBySession.get(sid)! / qsCount) * 10) / 10 : null,
      snr_db_avg: snrCount > 0 ? Math.round((snrDbSumBySession.get(sid)! / snrCount) * 10) / 10 : null,
      speech_ratio_avg: srCount > 0 ? Math.round((speechRatioSumBySession.get(sid)! / srCount) * 1000) / 1000 : null,
      pii_interval_samples: piiSamplesBySession.get(sid) ?? [],
      speakers: speakersBySession.get(sid) ?? [],
    }
  })

  return c.json({
    data: {
      sessions,
      total: count ?? 0,
      filteredDurationSec,
      pendingCount: counts[0].count ?? 0,
      inReviewCount: counts[1].count ?? 0,
      approvedCount: counts[2].count ?? 0,
      rejectedCount: counts[3].count ?? 0,
      needsRevisionCount: counts[4].count ?? 0,
    },
  })
})

// ── POST /api/admin/reviews/:sessionId ───────────────────────────────
// 주의: bulk-auto-approve 가 :sessionId 패턴에 매칭되지 않도록 명시 차단
adminReviews.post('/reviews/:sessionId{[0-9a-f-]+}', async (c) => {
  const sessionId = c.req.param('sessionId')
  const body = getBody<{ status?: string; note?: string }>(c)
  const status = body?.status

  if (!status || !VALID_REVIEW.has(status)) {
    return c.json({ error: 'invalid review status' }, 400)
  }

  const { data: existingRaw, error: fetchErr } = await supabaseAdmin
    .from('sessions')
    .select(REVIEW_TRANSITION_SELECT)
    .eq('id', sessionId)
    .single()

  if (fetchErr || !existingRaw) {
    return c.json({ error: 'session not found' }, 404)
  }

  // 동적 select 문자열은 supabase-js 가 컬럼 타입을 추론하지 못하므로 명시 캐스트.
  const existing = existingRaw as unknown as Record<string, unknown>
  const from = (existing.review_status as string) ?? 'pending'
  const complete = pipelineComplete(existing)

  if (!isAllowedTransition(from, status, complete)) {
    return c.json(
      {
        error: `invalid transition: ${from} → ${status}` +
          (from === 'pending' && !complete ? ' (pipeline not complete)' : ''),
      },
      409,
    )
  }

  const { error: updateErr } = await supabaseAdmin
    .from('sessions')
    .update({ review_status: status })
    .eq('id', sessionId)

  if (updateErr) {
    return c.json({ error: updateErr.message }, 500)
  }

  // 창 B: 승인 직후 판매 적격 평가/세팅(best-effort — 전환 응답을 막지 않음).
  if (status === 'approved') {
    try {
      await applyDatasetEligibility([sessionId])
    } catch (err) {
      console.error('[admin-reviews] dataset eligibility eval failed (single)', { sessionId, err })
    }
  }

  return c.json({ data: { ok: true } })
})

// ── POST /api/admin/reviews/bulk-auto-approve (STAGE 12) ──────────────
//
// 자동 승인 가능한 세션을 일괄 review_status='approved' 로 전환.
//
// 자동 승인 조건 (모든 utterance 대상, excluded 제외):
//   1. quality_grade='A'
//   2. text 에 숫자 7자리+ 없음
//   3. duration_seconds >= 1.0
//   4. transcript_text 비어있지 않음
//   5. speaker_id 정상 할당
// + 통화 위험도 not high (분산 PII / 인증정보 키워드 없음)
//
// body:
//   - dryRun?: boolean  → true 면 카운트/사유만 반환, DB 변경 X (기본 false)
//   - sessionIds?: string[]  → 지정 세션만 검사 (없으면 in_review 전체)
//
// 응답:
//   { approved: N, skipped: M, details: [{sessionId, eligible, reasons}] }
adminReviews.post('/reviews/bulk-auto-approve', async (c) => {
  const body = getBody<{ dryRun?: boolean; sessionIds?: string[] }>(c)
  const dryRun = body?.dryRun ?? false

  // 대상 세션 선정 — in_review + 파이프라인 완료
  let sessionQuery = supabaseAdmin
    .from('sessions')
    .select(REVIEW_TRANSITION_SELECT)
    .eq('review_status', 'in_review')

  if (body?.sessionIds && body.sessionIds.length > 0) {
    sessionQuery = sessionQuery.in('id', body.sessionIds)
  }

  const { data: sessionRows, error: sessErr } = await sessionQuery
  if (sessErr) return c.json({ error: sessErr.message }, 500)

  // 동적 select 문자열은 supabase-js 가 컬럼 타입을 추론하지 못하므로 명시 캐스트.
  const sessionRecords = (sessionRows ?? []) as unknown as Record<string, unknown>[]
  const candidateSessions = sessionRecords.filter((s) => pipelineComplete(s))
  const candidateIds = candidateSessions.map((s) => s.id as string)

  if (candidateIds.length === 0) {
    return c.json({ data: { approved: 0, skipped: 0, details: [] } })
  }

  // 모든 utterances 한 번에 로드 (5000건 cap 가정)
  const { data: utts, error: uttErr } = await supabaseAdmin
    .from('utterances')
    .select('id, session_id, transcript_text, duration_seconds, speaker_id, quality_grade, review_status')
    .in('session_id', candidateIds)
    .limit(50000)

  if (uttErr) return c.json({ error: uttErr.message }, 500)

  // session_id 별 그루핑
  const byId = new Map<string, Array<typeof utts[number]>>()
  for (const u of utts ?? []) {
    const k = u.session_id as string
    if (!byId.has(k)) byId.set(k, [])
    byId.get(k)!.push(u)
  }

  const eligible: string[] = []
  const details: Array<{ sessionId: string; eligible: boolean; reasons: string[] }> = []

  for (const sid of candidateIds) {
    const sessionUtts = (byId.get(sid) ?? []).map((u) => ({
      id: u.id as string,
      text: (u.transcript_text as string | null) ?? null,
      duration_seconds: Number(u.duration_seconds ?? 0),
      speaker_id: (u.speaker_id as string | null) ?? null,
      quality_grade: (u.quality_grade as string | null) ?? null,
      review_status: (u.review_status as string) ?? 'pending',
    }))
    const check = checkSessionAutoApproval(sessionUtts)
    details.push({ sessionId: sid, eligible: check.eligible, reasons: check.reasons.slice(0, 5) })
    if (check.eligible) eligible.push(sid)
  }

  if (dryRun) {
    return c.json({
      data: { approved: 0, skipped: candidateIds.length - eligible.length, eligibleCount: eligible.length, details },
    })
  }

  // 실제 일괄 업데이트
  if (eligible.length > 0) {
    const { error: updateErr } = await supabaseAdmin
      .from('sessions')
      .update({ review_status: 'approved', label_source: 'auto:bulk_review' })
      .in('id', eligible)
    if (updateErr) return c.json({ error: updateErr.message }, 500)

    // 창 B: 일괄 승인 직후 판매 적격 평가/세팅(best-effort).
    try {
      await applyDatasetEligibility(eligible)
    } catch (err) {
      console.error('[admin-reviews] dataset eligibility eval failed (bulk)', { count: eligible.length, err })
    }
  }

  return c.json({
    data: {
      approved: eligible.length,
      skipped: candidateIds.length - eligible.length,
      details,
    },
  })
})

// ── POST /api/admin/reviews/re-evaluate-eligibility (창 B 수동 재평가) ──
//
// approved 세션의 session_dataset_eligible 을 재평가/세팅한다.
// body:
//   - sessionIds?: string[]  → 지정 세션만 (없으면 approved 전체)
//   - dryRun?: boolean        → true 면 평가만, DB 변경 X
// 응답: { evaluated, setTrue, setFalse, results: [{id, eligible, reasons, warnings, exportModes}] }
adminReviews.post('/reviews/re-evaluate-eligibility', async (c) => {
  const body = getBody<{ sessionIds?: string[]; dryRun?: boolean }>(c)
  try {
    const summary = await applyDatasetEligibility(body?.sessionIds, { dryRun: body?.dryRun === true })
    return c.json({ data: summary })
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unknown error'
    console.error('[admin-reviews] re-evaluate-eligibility failed', { err })
    return c.json({ error: msg }, 500)
  }
})

// ── GET /api/admin/sessions/:sessionId ───────────────────────────────
adminReviews.get('/sessions/:sessionId', async (c) => {
  const sessionId = c.req.param('sessionId')
  const { data, error } = await supabaseAdmin
    .from('sessions')
    .select('*')
    .eq('id', sessionId)
    .single()
  if (error || !data) return c.json({ error: 'session not found' }, 404)
  // gpu_* → upload/pii API 키 별칭
  const row = data as unknown as Record<string, unknown>
  return c.json({
    data: {
      id: row.id as string,
      user_id: row.user_id as string,
      // STAGE 6 — raw title 비노출. 합성 display_title.
      title: formatDisplayTitle(
        (row.session_seq as number | null) ?? null,
        (row.date as string | null) ?? null,
        (row.duration as number | null) ?? null,
      ),
      date: row.date as string,
      duration_seconds: (row.duration as number) ?? 0,
      consent_status: row.consent_status as string,
      consented_at: row.consented_at as string,
      upload_status: (row.gpu_upload_status as string) ?? 'pending',
      upload_error_message: (row.gpu_last_error as string | null) ?? null,
      raw_audio_url_present: row.raw_audio_url != null,
      stt_status: (row.stt_status as string) ?? 'pending',
      diarize_status: (row.diarize_status as string) ?? 'pending',
      pii_status: (row.gpu_pii_status as string) ?? 'pending',
      quality_status: (row.quality_status as string) ?? 'pending',
      review_status: (row.review_status as string) ?? 'pending',
    },
  })
})

// ── GET /api/admin/sessions  (검수 승인된 통화 목록 — 납품 페이지용) ──
adminReviews.get('/sessions', async (c) => {
  const url = new URL(c.req.url)
  const reviewStatus = url.searchParams.get('review_status') ?? undefined
  const search = url.searchParams.get('q') ?? undefined
  const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') ?? '100', 10) || 100))

  let query = supabaseAdmin
    .from('sessions')
    .select('id, session_seq, date, duration, consent_status, review_status')
    .order('consented_at', { ascending: false, nullsFirst: false })
    .limit(limit)

  if (reviewStatus && VALID_REVIEW.has(reviewStatus)) {
    query = query.eq('review_status', reviewStatus)
  }
  if (search) {
    // STAGE 6.8 — raw title 매칭 (응답엔 미노출)
    query = query.or(`title.ilike.%${search}%,id.ilike.${search}%${isUuid(search) ? `,user_id.eq.${search}` : ''}`)
  }

  const { data, error } = await query
  if (error) return c.json({ error: error.message }, 500)
  return c.json({
    data: (data ?? []).map((row) => {
      const r = row as unknown as Record<string, unknown>
      return {
        id: r.id as string,
        // STAGE 6 — 합성 display_title
        title: formatDisplayTitle(
          (r.session_seq as number | null) ?? null,
          (r.date as string | null) ?? null,
          (r.duration as number | null) ?? null,
        ),
        duration_seconds: (r.duration as number) ?? 0,
        consent_status: r.consent_status as string,
      }
    }),
  })
})

export default adminReviews

import { createPortal } from 'react-dom'
import { buildFrontCorner, frontCornerEmitterId, frontCornerLabel, frontCornerReceiverId } from './front-corner'
import { createLeakPreviewPointTransform } from './leak-preview-geometry'
import { PrecisionPreparation } from './precision-preparation'
import { cadExportFilename } from '@/lib/cad-export-filename'
import { leakPreviewPointsInRoi, precisionPreviewRoiLabel, previewDisplayRois } from '@/features/viewer/leak-preview-roi'
import { createObserverObservationIndex, highestObservedLuminance, representativeObservations, resolveDisplayedObserverPoint, withObserverAreaFootprint } from './observer-point-selection'
import { pointListGroups, type PointListGrouping } from './point-list-groups'
import { filterLeakDisplay } from './leak-display-filter'
import { LeakDisplayFilterControls } from './leak-display-filter-controls'
import { pathValidationAdvice } from './validation-guidance'
import { ValidationNextStep } from './validation-next-step'
import { PreviewRunStatus } from './preview-run-status'
import { CollapsibleSection } from '@/components/common/collapsible-section'
import { planObserverSampling } from './observer-sampling'
import { ObserverCaseComparison } from './observer-case-comparison'
import { SensorComparisonDialog } from './sensor-comparison-dialog'
import { installAiReviewExport } from './ai-review-export'
import { ForwardPathReplayResult } from './forward-path-replay-result'
import type { ForwardPathReplay } from '@/api/client'
import { previewBlockerInputs, previewBlockersChanged, previewSignature, samePreviewSignature } from './leak-preview-signature'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Cuboid, Eye, EyeOff, LocateFixed, LoaderCircle, Minus, Play, Plus, StopCircle, Trash2 } from 'lucide-react'

import {
  apiClient,
  apiQueryKeys,
  type ScenePayload,
  type EmitterAimSpec,
  type ReceiverSpec,
  type RayTraceRequest,
  useRayTraceJobQuery,
  useStartRayTraceMutation,
  useStopRayTraceMutation,
} from '@/api'
import { ComputeExecutionStatus } from '@/features/results/compute-execution-status'
import { HelpTooltip } from '@/components/common/help-tooltip'
import { createExcelWorkbook } from '@/lib/xlsx-export'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { NumberInput } from '@/components/ui/number-input'
import { nextSpecId, rayObjectDisplayName } from '@/features/raytracing'
import { buildRayTraceRequest, distributeIntegerBudget, LOCAL_FORWARD_EMITTER_ID, LOCAL_FORWARD_RECEIVER_ID } from '@/features/raytracing/ray-tracing-model'
import { buildPrecisionPreviewConstraints } from '@/features/raytracing/precision-preview-constraints'
import {
  groupRoiFacesByComponent,
} from '@/features/roi'
import { cn } from '@/lib/utils'
import { useWorkspaceStore, workspaceSelectors, workspaceStore } from '@/stores'

import {
  groupObserverCandidates,
  isLeakPreviewPointHighlighted,
  buildLeakPreviewRequest,
  escapeDirectionSummary,
  observerProbeSummary,
  observerNoDetectionMessage,
  createPreviewCadEmitters,
  createCandidateReceiver,
  getLeakPreviewBounds,
  candidatePrecisionRoi,
  detectLeakPreviewCandidates,
  resolveLeakPreviewRoiFaces,
  type LeakPreviewCandidate,
  type LeakPreviewDirection,
  type LeakPreviewQuality,
} from './leak-preview-model'
import { leakPreviewStore, snapshotLeakPreviewProjectState, useLeakPreviewStore } from './leak-preview-store'

const precisionAimId = (sourceId: string) => `precision_aim_${sourceId}`

interface LeakPreviewPanelProps {
  scene?: ScenePayload
  onOpenPrecision(): void
  onSaveProject?(): void
  diagnosticsTarget?: HTMLElement | null
}

function riskPriority(value: number): 'High' | 'Medium' | 'Low' {
  if (value >= 0.67) return 'High'
  if (value >= 0.33) return 'Medium'
  return 'Low'
}

function pointRowLabel(candidate: LeakPreviewCandidate, index: number): string {
  const view = candidate.observerEvidence
  const angle = view ? `${view.horizontalDeg}°/${view.verticalDeg}°` : candidate.meanExitAngleDeg != null ? `${candidate.meanExitAngleDeg.toFixed(1)}°` : '—'
  const value = candidate.peakLuminanceNit !== undefined
    ? `광량 ${candidate.peakLuminanceNit.toExponential(2)} nit`
    : view ? `경로 ${candidate.sampledPathCount.toLocaleString()}회` : `광량 ${candidate.fluxLumen.toExponential(2)} lm`
  return `Point${index + 1} · ${angle} · ${value}`
}

function coordinate(value: number): string {
  return Number.isFinite(value) ? value.toFixed(1) : '0.0'
}

function cadFaceCount(scene: ScenePayload | undefined, faceIds: number[]): number {
  if (!scene) return faceIds.length
  const sourceIds = scene.mesh.face_source_ids
  if (!sourceIds) return faceIds.length
  const uniqueSourceIds = new Set<number>()
  for (const faceId of faceIds) uniqueSourceIds.add(sourceIds[faceId] ?? faceId)
  return uniqueSourceIds.size
}

const previewQualityLabel: Record<LeakPreviewQuality, string> = {
  fast: '100,000 Rays · 3 Reflections',
  balanced: '500,000 Rays · 5 Reflections',
  deep: '1,000,000 Rays · 20 Reflections',
}

const previewQualityName: Record<LeakPreviewQuality, string> = {
  fast: 'Fast',
  balanced: 'Balanced',
  deep: 'Deep Scan',
}

const previewDirectionOptions: Array<{ id: LeakPreviewDirection; label: string; axis: string }> = [
  { id: 'pos_z', label: '정면', axis: '+Z' },
  { id: 'neg_z', label: '후면', axis: '-Z' },
  { id: 'neg_x', label: '좌측', axis: '-X' },
  { id: 'pos_x', label: '우측', axis: '+X' },
  { id: 'pos_y', label: '상단', axis: '+Y' },
  { id: 'neg_y', label: '바닥', axis: '-Y' },
]

export function LeakPreviewPanel({ scene, onOpenPrecision, onSaveProject, diagnosticsTarget }: LeakPreviewPanelProps) {
  const [cornerSelected, setCornerSelected] = useState(false)
  const [cornerSize, setCornerSize] = useState(50)
  const [cornerFeedback, setCornerFeedback] = useState<{ text: string; warning: boolean } | null>(null)
  const [precisionDraft, setPrecisionDraft] = useState<{ caseId: string | null; candidate: LeakPreviewCandidate; receiver: ReceiverSpec } | null>(null)
  const [caseComparison, setCaseComparison] = useState(false)
  const comparisonCaseCount = useWorkspaceStore(state => state.cadCases.length)
  const pointViewMode = useLeakPreviewStore(state => state.pointViewMode)
  const pointSizePercent = useLeakPreviewStore(state => state.pointSizePercent)
  const setPointSizePercent = useLeakPreviewStore(state => state.setPointSizePercent)
  const setPointViewMode = useLeakPreviewStore(state => state.setPointViewMode)
  const [reportOpen, setReportOpen] = useState(false)
  const [candidatesCollapsed,setCandidatesCollapsed] = useState(true)
  const [candidatePage, setCandidatePage] = useState(0)
  const [listGrouping, setListGrouping] = useState<PointListGrouping>('none')
  const [groupFilter, setGroupFilter] = useState('all')
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set())
  const [groupPages, setGroupPages] = useState<Record<string, number>>({})
  const [groupDistance, setGroupDistance] = useState(15)
  const [groupUndo, setGroupUndo] = useState<ReturnType<typeof leakPreviewStore.getState> | null>(null)
  const [diagnosticMessage, setDiagnosticMessage] = useState('')
  const [validatingCandidateId, setValidatingCandidateId] = useState<string | null>(null)
  const [pathCheck, setPathCheck] = useState<{candidateId:string;signature:string;pathIdentity:string;valid:boolean;reason:string;replay?:ForwardPathReplay} | null>(null)
  const [pathCheckOpen, setPathCheckOpen] = useState(false)
  const pathCheckContent = useRef<HTMLDivElement>(null)
  const [comparisonRequest, setComparisonRequest] = useState<RayTraceRequest | null>(null)
  const [pathGuidance, setPathGuidance] = useState(false)
  const [pathGuidancePercent, setPathGuidancePercent] = useState(50)
  const candidateRows = useRef(new Map<string, HTMLElement>())
  const queryClient = useQueryClient()
  const activeCad = useWorkspaceStore(workspaceSelectors.activeCad)
  const activeCadCaseId = useWorkspaceStore(workspaceSelectors.activeCadCaseId)
  useEffect(() => { setComparisonRequest(null); setDiagnosticMessage('') }, [scene?.metadata.scene_token, activeCadCaseId])
  const selectedFaceIds = useWorkspaceStore(workspaceSelectors.selectedFaceIds)
  const selectedComponentIds = useWorkspaceStore(workspaceSelectors.selectedComponentIds)
  const bsdfAssets = useWorkspaceStore(workspaceSelectors.bsdfAssets)
  const materialAssignments = useWorkspaceStore(workspaceSelectors.materialAssignments)
  const transformRules = useWorkspaceStore(workspaceSelectors.transformRules)
  const excludedComponentIds = useWorkspaceStore(workspaceSelectors.excludedComponentIds)
  const deletedComponentIds = useWorkspaceStore(workspaceSelectors.deletedComponentIds)
  const hiddenComponentIds = useWorkspaceStore(workspaceSelectors.hiddenComponentIds)
  const componentNameOverrides = useWorkspaceStore(workspaceSelectors.componentNameOverrides)
  const emitters = useWorkspaceStore(workspaceSelectors.emitters)
  const receivers = useWorkspaceStore(workspaceSelectors.receivers)
  const rayTraceConfig = useWorkspaceStore(workspaceSelectors.rayTraceConfig)
  const actions = useWorkspaceStore(workspaceSelectors.actions)
  const sourceFaceIds = useLeakPreviewStore((state) => state.sourceFaceIds)
  const sourceEmitterIds = useLeakPreviewStore((state) => state.sourceEmitterIds)
  const setSourceEmitters = useLeakPreviewStore((state) => state.setSourceEmitters)
  const sourceMode = useLeakPreviewStore((state) => state.sourceMode)
  const sourceComponentIds = useLeakPreviewStore((state) => state.sourceComponentIds)
  const sourceBodyFaceCount = useLeakPreviewStore((state) => state.sourceBodyFaceCount)
  const migrateAllowedAreas = useLeakPreviewStore((state) => state.migrateAllowedAreas)
  const ensureScene = useLeakPreviewStore((state) => state.ensureScene)
  const boundSceneToken = useLeakPreviewStore((state) => state.sceneToken)
  const rebindSceneToken = useLeakPreviewStore((state) => state.rebindSceneToken)
  const detectionMode = useLeakPreviewStore((state) => state.detectionMode)
  const observer = useLeakPreviewStore((state) => state.observer)
  const setObserver = useLeakPreviewStore((state) => state.setObserver)
  const previewResult = useLeakPreviewStore((state) => state.result)
  const resultRestored = useLeakPreviewStore((state) => state.resultRestored)
  const observerSummary = useMemo(() => previewResult ? observerProbeSummary(previewResult) : null, [previewResult])
  const [observerSort, setObserverSort] = useState<'brightness' | 'angle'>('brightness')
  const observerViews = useMemo(() => {
    const views = observerSummary?.views.map((view,index) => ({view,index})) ?? []
    if (observerSummary?.measure === 'luminance_cd_m2' && observerSort === 'brightness') {
      views.sort((a,b) => (b.view.peak_luminance_nit ?? 0)-(a.view.peak_luminance_nit ?? 0) || a.index-b.index)
    }
    return views
  }, [observerSummary, observerSort])
  const angularSummary = previewResult ? escapeDirectionSummary(previewResult) : null
  const quality = useLeakPreviewStore((state) => state.quality)
  const directions = useLeakPreviewStore((state) => state.directions)
  const jobId = useLeakPreviewStore((state) => state.jobId)
  const rawCandidates = useLeakPreviewStore((state) => state.candidates)
  const groupDragSelection = useLeakPreviewStore(state => state.groupDragSelection)
  const rawPoints = useLeakPreviewStore(state => state.points)
  const displayFilter = useLeakPreviewStore(state => state.displayFilter)
  const setDisplayFilter = useLeakPreviewStore(state => state.setDisplayFilter)
  const display = useMemo(() => filterLeakDisplay(rawPoints, rawCandidates, observerSummary, displayFilter), [rawPoints, rawCandidates, observerSummary, displayFilter])
  const candidates = display.candidates
  const listGroups = useMemo(() => pointListGroups(candidates, listGrouping, groupDistance), [candidates, listGrouping, groupDistance])
  const filteredGroups = groupFilter === 'all' ? listGroups : listGroups.filter(group => group.id === groupFilter)
  const candidateIndices = useMemo(() => new Map(rawCandidates.map((point, index) => [point.id, index])), [rawCandidates])
  const itemCount = listGrouping === 'none' ? candidates.length : filteredGroups.length
  const candidatePageCount = Math.ceil(itemCount / 100)
  const safeCandidatePage = Math.min(candidatePage, Math.max(0, candidatePageCount - 1))
  const previewPoints = display.points
  const previewPointCount = previewPoints.length
  const observationIndex = useMemo(() => createObserverObservationIndex(previewPoints, observerSummary), [previewPoints, observerSummary])
  const rawObservationIndex = useMemo(() => rawPoints === previewPoints ? observationIndex : createObserverObservationIndex(rawPoints, observerSummary), [rawPoints, previewPoints, observationIndex, observerSummary])
  const visualizationVisible = useLeakPreviewStore((state) => state.visualizationVisible)
  const selectedCandidateId = useLeakPreviewStore((state) => state.selectedCandidateId)
  const selectedGroupIds = useLeakPreviewStore(state => state.selectedGroupCandidateIds)
  const selectedGroupSet = useMemo(() => new Set(selectedGroupIds), [selectedGroupIds])
  const selectCandidateGroup = useLeakPreviewStore(state => state.selectCandidateGroup)
  const selectedObservation = useLeakPreviewStore(state => state.selectedObservation)
  const currentPointView = useLeakPreviewStore(state => state.currentPointView)
  const selectedPointView = useLeakPreviewStore(state => state.selectedPointView)
  const displayRoiScopes = useWorkspaceStore(state => state.roiScopes)
  const pointsInRoi = useMemo(() => leakPreviewPointsInRoi(previewPoints, previewDisplayRois(displayRoiScopes)), [previewPoints, displayRoiScopes])
  const displayedAngle = useMemo(() => pointViewMode === 'all' ? undefined : pointViewMode === 'current' ? currentPointView :
    selectedPointView && [selectedPointView.horizontal, selectedPointView.vertical], [pointViewMode, currentPointView, selectedPointView])
  const displayedObservationIndex = useMemo(() => displayedAngle === undefined ? observationIndex :
    createObserverObservationIndex(displayedAngle ? pointsInRoi.filter(point =>
      point.observerAngles?.[0] === displayedAngle[0] && point.observerAngles?.[1] === displayedAngle[1]) : [], observerSummary),
  [displayedAngle, observationIndex, pointsInRoi, observerSummary])
  const selectedCandidate = useMemo(() => resolveDisplayedObserverPoint(
    candidates.find(candidate => candidate.id === selectedCandidateId), selectedObservation, pointsInRoi, observerSummary, observationIndex,
    displayedAngle), [candidates, selectedCandidateId, selectedObservation, pointsInRoi, observerSummary, observationIndex, displayedAngle])
  const candidateRevealRequest = useLeakPreviewStore((state) => state.candidateRevealRequest)
  const keyboardPointFocus = useRef<string | null>(null)
  const ignoreAreas = useLeakPreviewStore((state) => state.ignoreAreas)
  const blockers = useLeakPreviewStore((state) => state.blockers)
  const runSignature = useLeakPreviewStore((state) => state.runSignature)
  const setSourceFaceIds = useLeakPreviewStore((state) => state.setSourceFaceIds)
  const setSourceBody = useLeakPreviewStore((state) => state.setSourceBody)
  const setSourceMode = useLeakPreviewStore((state) => state.setSourceMode)
  const setQuality = useLeakPreviewStore((state) => state.setQuality)
  const toggleDirection = useLeakPreviewStore((state) => state.toggleDirection)
  const setJobId = useLeakPreviewStore((state) => state.setJobId)
  const setRunSignature = useLeakPreviewStore((state) => state.setRunSignature)
  const setDetection = useLeakPreviewStore((state) => state.setDetection)
  const clearDetection = useLeakPreviewStore((state) => state.clearDetection)
  const setVisualizationVisible = useLeakPreviewStore((state) => state.setVisualizationVisible)
  const selectCandidate = useLeakPreviewStore((state) => state.selectCandidate)
  const finishIgnoreAreaSelection = useLeakPreviewStore((state) => state.finishIgnoreAreaSelection)
  const removeCandidate = useLeakPreviewStore((state) => state.removeCandidate)
  const finishBlockerAreaSelection = useLeakPreviewStore((state) => state.finishBlockerAreaSelection)
  const startMutation = useStartRayTraceMutation()
  const stopMutation = useStopRayTraceMutation()
  const jobQuery = useRayTraceJobQuery(jobId)
  const job = jobQuery.data
  const handledRunRef = useRef<string | null>(null)
  const [message, setMessage] = useState('')
  const [pickingTarget, setPickingTarget] = useState<'source' | null>(null)

  useEffect(() => {
    if (candidateRevealRequest) {
      setReportOpen(true)
      setCandidatesCollapsed(false)
      const index = candidates.findIndex((candidate) => candidate.id === candidateRevealRequest.candidateId)
      if (index >= 0) {
        if (listGrouping === 'none') setCandidatePage(Math.floor(index / 100))
        else {
          const groupIndex = listGroups.findIndex(group => group.members.some(point => point.id === candidateRevealRequest.candidateId))
          if (groupIndex >= 0) {
            setGroupFilter('all')
            setExpandedGroups(previous => new Set([...previous, listGroups[groupIndex].id]))
            setGroupPages(previous => ({ ...previous, [listGroups[groupIndex].id]: Math.floor(listGroups[groupIndex].members.findIndex(point => point.id === candidateRevealRequest.candidateId) / 100) }))
            setCandidatePage(Math.floor(groupIndex / 100))
          }
        }
      }
    }
  }, [candidateRevealRequest, candidates, listGrouping, listGroups])

  useEffect(() => {
    if (candidateRevealRequest && reportOpen && !candidatesCollapsed) {
      candidateRows.current.get(candidateRevealRequest.candidateId)?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [candidateRevealRequest, reportOpen, candidatesCollapsed, safeCandidatePage, expandedGroups, groupPages])
  useEffect(() => { setCandidatePage(0); setGroupUndo(null); setGroupFilter('all'); setExpandedGroups(new Set()); setGroupPages({}) }, [previewResult?.run_id, activeCadCaseId])

  useEffect(() => {
    if (groupFilter !== 'all' && !listGroups.some(group => group.id === groupFilter)) setGroupFilter('all')
  }, [groupFilter, listGroups])

  useEffect(() => {
    if (candidatesCollapsed || !keyboardPointFocus.current) return
    const row = candidateRows.current.get(keyboardPointFocus.current)
    if (!row) return
    row.querySelector<HTMLButtonElement>('[data-leak-point-select]')?.focus({ preventScroll: true })
    row.scrollIntoView?.({ block: 'nearest' })
    keyboardPointFocus.current = null
  }, [selectedCandidateId, safeCandidatePage, candidatesCollapsed, expandedGroups, groupPages])

  useEffect(() => {
    if (scene) ensureScene(scene.metadata.scene_token)
  }, [ensureScene, scene, boundSceneToken, runSignature])

  useEffect(() => {
    if (scene) migrateAllowedAreas()
  }, [migrateAllowedAreas, scene])

  const activeJob = job?.job_id === jobId ? job : undefined
  const previewElapsed = activeJob?.total_elapsed_sec
  const previewTimings = [
    { label: '준비', seconds: activeJob?.preparation_elapsed_sec },
    { label: '추적', seconds: activeJob?.trace_elapsed_sec },
    { label: '결과 정리', seconds: activeJob?.post_elapsed_sec },
  ]
  // Starting Preview clears the previous result. A retained result belongs to
  // a completed run and can be used while its job record is unavailable.
  const waitingForJob = Boolean(jobId && !activeJob && !previewResult)
  const isRunning = startMutation.isPending || waitingForJob || activeJob?.status === 'queued' || activeJob?.status === 'running'
  const queryError = jobId && jobQuery.isError && !previewResult ? `작업 상태 조회 실패 · Job ${jobId} · ${jobQuery.error instanceof Error ? jobQuery.error.message : '서버 응답을 확인할 수 없습니다.'}` : null
  const terminalStatus = activeJob?.status === 'failed'
    ? `해석 실패 · ${Math.round(activeJob.progress * 100)}% · Job ${activeJob.job_id} · ${activeJob.error || '알 수 없는 서버 오류'}`
    : activeJob?.status === 'cancelled' || (activeJob?.status === 'completed' && (activeJob.phase === 'stopped' || activeJob.stopped_early))
      ? `중지 · Job ${activeJob.job_id} · ${activeJob.phase_detail ?? '부분 결과'}`
      : activeJob?.status === 'completed' ? `해석 완료 · Job ${activeJob.job_id}` : null
  const isPreparing = job?.status === 'running' && job.phase === 'preparing'
  const isFinalizing = job?.status === 'running' &&
    (job.phase === 'aggregating' || job.phase === 'serializing')
  const activeEmitterIds = new Set(emitters.filter(emitter => emitter.enabled).map(emitter => emitter.emitter_id))
  const availableEmitters = emitters.flatMap(emitter => {
    if (emitter.emitter_id === LOCAL_FORWARD_EMITTER_ID || emitter.emitter_id.startsWith('precision_aim_')) return []
    if (emitter.enabled) return [emitter]
    // Precision temporarily enables the aimed copy in place of the Preview source.
    return activeEmitterIds.has(precisionAimId(emitter.emitter_id)) ? [{ ...emitter, enabled: true }] : []
  })
  const selectedEmitters = availableEmitters.filter((emitter) => sourceEmitterIds.includes(emitter.emitter_id))
  const hasPreviewSource = sourceMode === 'emitters'
    ? selectedEmitters.length > 0 && selectedEmitters.length === sourceEmitterIds.length
    : sourceMode === 'body' ? sourceComponentIds.length > 0 : sourceFaceIds.length > 0
  const sourceCadFaceCount = useMemo(
    () => cadFaceCount(scene, sourceFaceIds),
    [scene, sourceFaceIds],
  )
  const observerBounds = scene ? getLeakPreviewBounds(scene, transformRules) : null
  const observerPlan = planObserverSampling(observer, sourceMode === 'emitters' ? selectedEmitters.length : sourceMode === 'body' ? sourceComponentIds.length*2 : 2,
    observerBounds ? { minimum: observerBounds.minimum, maximum: observerBounds.maximum, direction: directions[0] ?? 'neg_z' } : undefined)
  const pairLocalAngleInputs = observer.coverage !== 'hemisphere' &&
    observer.measurement !== 'radiance' && !observerPlan.fullDetail
  const analysisOnly = <T extends { visible?: boolean; label?: string }>(items: T[]) => items.map(({ visible: _visible, label: _label, ...item }) => item)
  const inputSignatureForSceneToken = (sceneToken: string | null) => previewSignature({
    sceneToken,
    sourceFaceIds,
    sourceMode,
    sourceComponentIds,
    sourceBodyFaceCount,
    sourceEmitterIds,
    existingEmitters: sourceMode === 'emitters' ? analysisOnly(selectedEmitters) : undefined,
    quality,
    detectionMode,
    observer,
    ...(observer.search_mode === 'full_detail' ? { precisionConfig: rayTraceConfig } : {}),
    directions,
    materialAssignments,
    bsdfAssets: bsdfAssets.map((asset) => ({ id: asset.id, transport: asset.transport })),
    transformRules,
    excludedComponentIds,
    deletedComponentIds,
    blockers: previewBlockerInputs(blockers),
    allowedAreas: analysisOnly(ignoreAreas),
  })
  const previewInputSignature = inputSignatureForSceneToken(
    scene?.metadata.scene_token ?? null,
  )
  const previewInputsChanged = Boolean(scene && boundSceneToken === scene.metadata.scene_token &&
    runSignature && !samePreviewSignature(runSignature, previewInputSignature))
  const inputChangeMessage = previewInputsChanged && activeJob?.status !== 'failed' && activeJob?.status !== 'cancelled'
    ? isRunning ? '설정 변경 · 실행 중인 작업은 기존 조건으로 계속 진행합니다.'
      : previewBlockersChanged(runSignature, blockers) ? 'Blocker 변경 전 결과 · Preview 재실행 필요'
      : '설정 변경 전 결과 · Preview 재실행 필요'
    : null
  const precisionPreparationBlock = previewInputsChanged ? 'Preview 검사 조건 변경 · 재실행 필요'
    : validatingCandidateId !== null ? '경로 검증 진행 중'
    : waitingForJob ? (queryError ? 'Preview 작업 상태 조회 실패' : 'Preview 작업 상태 확인 중')
    : isRunning ? 'Preview 실행 중'
    : !selectedCandidate ? (selectedCandidateId && pointViewMode !== 'all' ? '표시 각도에 검출 경로 없음' : '검출점 선택 필요')
    : null
  const canResumePreview = Boolean(job?.resume_available && job.job_id === jobId &&
    samePreviewSignature(runSignature, previewInputSignature) && observer.enabled && observer.measurement === 'radiance')

  useEffect(() => {
    return () => actions.setEmitterFaceSelectionArmed(false)
  }, [actions])

  useEffect(() => {
    return () => {
      finishIgnoreAreaSelection()
      finishBlockerAreaSelection()
      actions.setRoiBoxSelectionArmed(false)
    }
  }, [actions, finishBlockerAreaSelection, finishIgnoreAreaSelection])

  useEffect(() => {
    if (previewResult || !scene || !jobId || job?.job_id !== jobId || job.status !== 'completed') return
    if (!job.result) { setMessage(`결과 누락 · Job ${jobId} · 서버가 완료 결과를 반환하지 않았습니다.`); return }
    if (runSignature && !samePreviewSignature(runSignature, previewInputSignature)) return
    try {
      if (detectionMode === 'escape_directions' && !escapeDirectionSummary(job.result)) {
        setMessage(`결과 확인 실패 · Job ${jobId} · 방향별 유출 집계 결과가 없습니다. 서버와 화면 버전을 확인하세요.`)
        return
      }
      const probe = observerProbeSummary(job.result)
      if (detectionMode === 'escape_directions' && observer.enabled && (!probe ||
        (observer.measurement === 'radiance' && probe.measure !== 'luminance_cd_m2'))) {
        setMessage(`결과 확인 실패 · Job ${jobId} · 역추적 집계가 없거나 유효하지 않습니다. 서버와 화면 버전을 확인하세요.`)
        return
      }
      const detectionKey = `${job.job_id}:${detectionMode}:${JSON.stringify(analysisOnly(ignoreAreas))}`
      if (handledRunRef.current === detectionKey) return
      handledRunRef.current = detectionKey
      const detection = detectLeakPreviewCandidates(scene, job.result, {
        quality,
        ignoreAreas,
        transformRules,
      })
      setDetection(job.result, detection.points, detection.candidates)
      setMessage(
        job.phase === 'stopped' || job.stopped_early || observerProbeSummary(job.result)?.stopped
          ? `Preview를 중지했습니다. 중지 시점까지 빛샘 후보 ${detection.candidates.length}개가 검출되었습니다.`
          : detection.candidates.length > 0
          ? `빛샘 후보 ${detection.candidates.length}개 검출`
          : observerNoDetectionMessage(probe),
      )
    } catch (error) {
      console.error(`[Preview] result processing failed | Job ${jobId}`, error)
      setMessage(`결과 처리 실패 · Job ${jobId} · ${error instanceof Error ? error.message : String(error)}`)
    }
  }, [detectionMode, observer.enabled, observer.measurement, ignoreAreas, job, jobId, previewInputSignature, previewResult, quality, runSignature, scene, setDetection, transformRules])

  useEffect(() => {
    if (job?.status !== 'cancelled') return
    setMessage('Preview를 중지했습니다.')
  }, [job])

  useEffect(() => {
    if (job?.status !== 'failed') return
    setMessage(`Preview 실행 실패 · Job ${job.job_id} · ${job.error}`)
  }, [job])

  const finishFaceSelection = async () => {
    if (sourceMode === 'body') {
      if (selectedComponentIds.length === 0) {
        setMessage('3D Viewer에서 광원 Body를 하나 이상 선택하세요.')
        return
      }
      const selectedIds = new Set(selectedComponentIds)
      const bodyFaceCount = scene?.components
        .filter((component) => selectedIds.has(component.component_id))
        .reduce((sum, component) => sum + Math.max(component.face_count, component.face_indices.length), 0) ?? 0
      if (bodyFaceCount === 0 || !scene?.components.some((component) => selectedIds.has(component.component_id))) {
        setMessage('선택한 Body에서 발광 CAD 표면을 찾지 못했습니다.')
        return
      }
      setSourceBody(selectedComponentIds, bodyFaceCount)
      setMessage(`광원 Body ${selectedComponentIds.length}개 표면 광원이 등록되었습니다.`)
    } else {
      if (selectedFaceIds.length === 0) {
        setMessage('3D Viewer에서 광원 CAD Face를 하나 이상 선택하세요.')
        return
      }
      setSourceFaceIds(selectedFaceIds)
      setMessage(`광원 Face ${selectedFaceIds.length}개가 등록되었습니다.`)
    }
    setPickingTarget(null)
    actions.setEmitterFaceSelectionArmed(false)
    actions.setSelectedComponentIds([])
    clearDetection()
  }

  const runPreview = async (restart = false) => {
    if (!scene || !hasPreviewSource || isRunning) return
    finishBlockerAreaSelection()
    actions.setRoiBoxSelectionArmed(false)
    clearDetection()
    handledRunRef.current = null
    const expectedResume = canResumePreview && !restart
    setMessage(expectedResume ? '중단한 관찰 휘도 역추적을 이어 실행합니다.' : '전체 세트의 외부 유출광을 탐색하고 있습니다.')
    try {
      const start = (requestScene: ScenePayload) => startMutation.mutateAsync({
        request: { ...buildLeakPreviewRequest({
          scene: requestScene,
          sourceFaceIds,
          sourceComponentIds: sourceMode === 'body' ? sourceComponentIds : [],
          quality,
          maxDepth: rayTraceConfig.max_depth,
          precisionConfig: rayTraceConfig,
          detectionMode,
          observer,
          directions,
          computeBackend: rayTraceConfig.compute_backend,
          materialAssignments,
          bsdfAssets,
          existingEmitters: sourceMode === 'emitters' ? analysisOnly(selectedEmitters) : undefined,
          transformRules,
          excludedComponentIds,
          deletedComponentIds,
          blockers,
          allowedAreas: ignoreAreas,
        }), resume_scope: `preview:${activeCadCaseId ?? ''}`, ...(restart ? { restart_from_beginning: true } : {}) },
      })
      let started
      let runSceneToken = scene.metadata.scene_token
      try {
        started = await start(scene)
      } catch (error) {
        const cacheExpired = error instanceof Error &&
          error.message.includes('CAD scene cache expired')
        if (!cacheExpired || !activeCad?.path) throw error
        setMessage('CAD Scene 캐시를 자동 복구하고 있습니다.')
        const accessoryPaths = scene.metadata.source_files?.slice(1) ?? []
        const refreshed = await apiClient.refreshScene(
          activeCad.path, undefined, accessoryPaths, scene.metadata.viewer_binding ?? '',
        )
        const refreshedScene: ScenePayload = {
          ...scene,
          metadata: {
            ...scene.metadata,
            scene_token: refreshed.scene_token,
          },
        }
        rebindSceneToken(refreshed.scene_token)
        queryClient.setQueryData(
          apiQueryKeys.scene(activeCad.path, accessoryPaths),
          refreshedScene,
        )
        started = await start(refreshedScene)
        runSceneToken = refreshed.scene_token
        setMessage('CAD Scene 캐시 복구 완료 · Preview를 시작했습니다.')
      }
      setJobId(started.job_id)
      setRunSignature(inputSignatureForSceneToken(runSceneToken))
      if (started.resumed_from_job_id) setMessage(`관찰 휘도 이어 실행 · 처리 표본 ${started.processed_rays.toLocaleString()}개부터 계속합니다.`)
      else if (expectedResume) setMessage('보관 상태가 없거나 입력이 달라 Preview를 처음부터 실행합니다.')
    } catch (error) {
      setRunSignature(null)
      setMessage(`Preview 실행 실패: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const stopPreview = async () => {
    if (!jobId) return
    setMessage('Preview 중지를 요청했습니다.')
    try {
      await stopMutation.mutateAsync({ jobId })
    } catch (error) {
      setMessage(`Preview 중지 실패: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const highlight = useLeakPreviewStore((state) => state.highlight)
  const setHighlight = useLeakPreviewStore((state) => state.setHighlight)
  const angleHighlightedCandidates = useMemo(() => new Set(previewPoints.filter(point =>
    highlight && isLeakPreviewPointHighlighted(point, highlight, null)).map(point => point.candidateId)), [previewPoints, highlight])

  const buildPrecisionReceiver = (candidate: LeakPreviewCandidate, candidateIndex: number) =>
    createCandidateReceiver(withObserverAreaFootprint(candidate, observerSummary, rawObservationIndex),
      candidateIndex, scene, transformRules)

  const ensureCandidateReceiver = (candidate: LeakPreviewCandidate, generated: ReceiverSpec, aim?: EmitterAimSpec) => {
    if (!aim && pathGuidance && candidate.observerEvidence && generated.observer_reference_path) {
      generated.path_guidance_percent = pathGuidancePercent
    }
    const existing = receivers.find((receiver) => receiver.receiver_id !== LOCAL_FORWARD_RECEIVER_ID && receiver.reference_mode === 'leak_preview_candidate' &&
      (generated.view_angles ? receiver.view_angles?.axis === generated.view_angles.axis &&
        receiver.view_angles.horizontal_deg === generated.view_angles.horizontal_deg &&
        receiver.view_angles.vertical_deg === generated.view_angles.vertical_deg : !receiver.view_angles) &&
      Math.abs(receiver.normal.reduce((sum, value, axis) => sum + value * generated.normal[axis], 0) - 1) < 1e-6 &&
      Math.hypot(...receiver.center.map((value, axis) => value - generated.center[axis])) < .1)
    if (existing) {
      // Regeneration must use the same sensor contract as path validation,
      // rather than retaining edited acceptance, flip, size or view settings.
      const receiver = { ...generated, receiver_id: existing.receiver_id, display_name: existing.display_name }
      actions.upsertReceiver(receiver)
      return receiver
    }
    const receiver = { ...generated,
      receiver_id: nextSpecId('receiver', receivers.map((receiver) => receiver.receiver_id)),
    }
    actions.upsertReceiver(receiver)
    return receiver
  }

  const precisionSources = () => {
    if (!scene || !hasPreviewSource) return []
    const budget = Math.max(100_000, rayTraceConfig.ray_count)
    return sourceMode === 'emitters' ? selectedEmitters : createPreviewCadEmitters(
      scene, sourceFaceIds, sourceMode === 'body' ? sourceComponentIds : [], budget)
  }

  const ensurePrecisionEmitters = (aim?: EmitterAimSpec) => {
    const sources = precisionSources()
    if (!sources.length) return
    const budget = Math.max(100_000, rayTraceConfig.ray_count)
    const rays = distributeIntegerBudget(budget, sources.map(source => source.ray_count))
    const activeIds = new Set<string>()
    for (const [index, source] of sources.entries()) {
      const id = sourceMode === 'emitters' ? source.emitter_id : `preview_emitter_${String(index + 1).padStart(3, '0')}`
      const aimedId = aim ? precisionAimId(id) : id
      activeIds.add(aimedId)
      if (aim) {
        actions.upsertEmitter({ ...source, emitter_id: aimedId, enabled: true, visible: true, aim,
          array_group_id: null, array_index: null, array_power_basis: null,
          ray_count: sourceMode === 'emitters' ? source.ray_count : rays[index] })
        continue
      }
      const existing = emitters.find(emitter => emitter.emitter_id === id)
      const sameSurface = existing &&
        JSON.stringify(existing.face_indices) === JSON.stringify(source.face_indices) &&
        JSON.stringify(existing.source_component_ids) === JSON.stringify(source.source_component_ids)
      if (sourceMode === 'emitters') {
        if (existing && !existing.enabled) actions.setEmitterEnabled(id, true)
        continue
      }
      actions.upsertEmitter({ ...(sameSurface ? existing : source),
        emitter_id: id, ray_count: rays[index], enabled: true })
    }
    for (const item of emitters) {
      if (item.enabled && !activeIds.has(item.emitter_id)) actions.setEmitterEnabled(item.emitter_id, false)
    }
  }

  const candidateValidationRequest = (candidate: LeakPreviewCandidate) => {
    if (!scene) throw new Error('CAD를 먼저 불러오세요.')
    const receiver = buildPrecisionReceiver(candidate, 1)
    const workspace = workspaceStore.getState()
    return buildRayTraceRequest({ scene, projectName: 'Preview 센서 검증', emitters: workspace.emitters.filter(emitter => emitter.emitter_id !== LOCAL_FORWARD_EMITTER_ID),
      receivers: [receiver], materialAssignments: workspace.materialAssignments, bsdfAssets: workspace.bsdfAssets,
      transformRules: workspace.transformRules, excludedComponentIds: workspace.excludedComponentIds,
      deletedComponentIds: workspace.deletedComponentIds, roiScopes: workspace.roiScopes, config: workspace.rayTraceConfig,
      auxiliaryBlockers: buildPrecisionPreviewConstraints(blockers, ignoreAreas,
        Boolean(workspace.rayTraceConfig.apply_preview_blockers), Boolean(workspace.rayTraceConfig.apply_allowed_areas)) })
  }

  const validateCandidatePath = async (candidate: LeakPreviewCandidate) => {
    if (!scene || validatingCandidateId || isRunning) return
    if (!candidate.representativePath) { setDiagnosticMessage('경로 검증 실패 · 저장된 대표 경로가 없습니다.'); return }
    setValidatingCandidateId(candidate.id)
    setPathCheck(null)
    setPathCheckOpen(false)
    setDiagnosticMessage('대표 경로·정밀해석 Receiver 검증 중')
    try {
      const request = candidateValidationRequest(candidate)
      const response = await apiClient.validateObserverReceiver(request)
      if (leakPreviewStore.getState().sceneToken !== scene.metadata.scene_token || workspaceStore.getState().activeCadCaseId !== activeCadCaseId) return
      const check = response.receiver_checks[0]
      setPathCheck({candidateId:candidate.id,signature:previewInputSignature,pathIdentity:JSON.stringify(candidate.representativePath),valid:Boolean(check?.path_valid),reason:check?.diagnosis ?? 'unknown',replay:check?.forward_replay})
      setPathCheckOpen(true)
      const reasons: Record<string, string> = {
        source_position_or_emission_mismatch: '광원 위치·방출·출력 불일치', source_covered_by_blocker: '발광 위치가 Block에 차폐됨', occluded_segment: '기구물·Block 차폐',
        reflection_vertex_off_surface: '반사점이 실제 면 밖', visible_endpoint_off_surface: '관찰 점이 실제 면 밖',
        reflection_material_mismatch: '반사 재질·방향 불일치', reflection_depth_mismatch: '최대 반사 횟수 초과',
        reflection_disabled: '반사 계산 꺼짐', receiver_position_direction_acceptance_or_roi_mismatch: 'Receiver 위치·방향·Acceptance·ROI 불일치',
      }
      setDiagnosticMessage(check?.path_valid ? check.visible_endpoint_kind === 'virtual_emitter'
        ? '경로 검증 통과 · 가상 발광면'
        : '경로 검증 통과 · 생성될 Receiver 도달' : `경로 검증 실패 · ${reasons[check?.diagnosis ?? ''] ?? '대표 경로 확인 불가'}`)
    } catch (error) {
      setPathCheck({candidateId:candidate.id,signature:previewInputSignature,pathIdentity:JSON.stringify(candidate.representativePath),valid:false,reason:'api_error'})
      setPathCheckOpen(true)
      setDiagnosticMessage(`경로 검증 실패: ${error instanceof Error ? error.message : String(error)}`)
    } finally { setValidatingCandidateId(null) }
  }

  const createRoi = (candidate: LeakPreviewCandidate, receiverDraft: ReceiverSpec, aim?: EmitterAimSpec) => {
    if (!scene) return
    const candidateIndex = (candidateIndices.get(candidate.id) ?? 0) + 1
    const view = candidate.observerEvidence
    const path = candidate.representativePath
    setMessage('ROI 후보에 포함되는 CAD Face를 찾고 있습니다.')
    const localPoint = selectedObservation?.position ?? path?.at(-2) ?? candidate.center
    const clipBox = candidatePrecisionRoi(scene, candidate, transformRules)
    const faceIds = resolveLeakPreviewRoiFaces(
      scene,
      clipBox,
      hiddenComponentIds,
      deletedComponentIds,
      transformRules,
    )
    const components = groupRoiFacesByComponent(scene, faceIds, componentNameOverrides)
    if (components.length === 0) {
      setMessage('후보 위치에서 ROI로 만들 CAD Face를 찾지 못했습니다.')
      return
    }
    const roiLabel = precisionPreviewRoiLabel
    const existingRoi = workspaceStore.getState().roiScopes.find(scope =>
      scope.source === 'box' && scope.emissionOnly && scope.scopeId.startsWith(roiLabel + ' ') &&
      scope.clipBox && scope.clipBox.plane === clipBox.plane &&
      scope.clipBox.xMin === clipBox.xMin && scope.clipBox.xMax === clipBox.xMax &&
      scope.clipBox.yMin === clipBox.yMin && scope.clipBox.yMax === clipBox.yMax &&
      scope.clipBox.zMin === clipBox.zMin && scope.clipBox.zMax === clipBox.zMax &&
      scope.observerView?.horizontalDeg === view?.horizontalDeg &&
      scope.observerView?.verticalDeg === view?.verticalDeg &&
      scope.observerView?.direction.every((value, axis) => value === view?.direction[axis]) !== false &&
      JSON.stringify(scope.components) === JSON.stringify(components))
    for (const scope of workspaceStore.getState().roiScopes) {
      if (scope.active && scope.id !== existingRoi?.id) actions.setRoiScopeActive(scope.id, false)
    }
    if (existingRoi && !existingRoi.active) actions.setRoiScopeActive(existingRoi.id, true)
    if (!existingRoi) actions.addRoiScope({
      label: `${roiLabel} ${String(candidateIndex).padStart(2, '0')}`,
      source: 'box',
      view: 'coordinate',
      components,
      clipBox,
      emissionOnly: true,
      observerView: candidate.observerEvidence ? {
        horizontalDeg: candidate.observerEvidence.horizontalDeg, verticalDeg: candidate.observerEvidence.verticalDeg,
        direction: candidate.observerEvidence.direction,
      } : undefined,
      point: { x: localPoint[0], y: localPoint[1], z: localPoint[2] },
    })
    const receiver = ensureCandidateReceiver(candidate, { ...receiverDraft }, aim)
    for (const other of receivers) {
      if (other.receiver_id !== receiver.receiver_id && other.enabled) actions.setReceiverEnabled(other.receiver_id, false)
    }
    actions.setReceiverEnabled(receiver.receiver_id, true)
    if (emitters.some(emitter => emitter.emitter_id === LOCAL_FORWARD_EMITTER_ID && emitter.enabled)) {
      actions.setEmitterEnabled(LOCAL_FORWARD_EMITTER_ID, false)
    }
    ensurePrecisionEmitters(aim)
    setPrecisionDraft(null)
    setMessage('정밀해석 설정을 준비했습니다.')
    onOpenPrecision()
  }

  const renderCandidateRow = (candidate: LeakPreviewCandidate) => {
    const index = candidateIndices.get(candidate.id) ?? 0
    const selected = candidate.id === selectedCandidateId || selectedGroupSet.has(candidate.id) || angleHighlightedCandidates.has(candidate.id)
    return (
      <article
        key={candidate.id}
        data-point-id={candidate.id}
        ref={(node) => { if (node) candidateRows.current.set(candidate.id, node); else candidateRows.current.delete(candidate.id) }}
        aria-label={`Point${index + 1}`}
        aria-current={selected ? 'true' : undefined}
        className={cn(
          'rounded-lg border p-2.5 transition-colors',
          selected ? 'border-orange-500 bg-orange-50 ring-2 ring-orange-500/50 dark:bg-orange-950/25' : 'border-border bg-background/40',
        )}
        onClick={event => {
          selectCandidate(candidate.id)
          event.currentTarget.querySelector<HTMLButtonElement>('[data-leak-point-select]')?.focus({ preventScroll: true })
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <Button size="icon-xs" variant="ghost" aria-label={`Delete Point${index + 1}`} onClick={(event) => { event.stopPropagation(); setGroupUndo(null); removeCandidate(candidate.id) }}><Trash2 /></Button>
          <button type="button" data-leak-point-select aria-pressed={selected} title={pointRowLabel(candidate, index)} className="min-w-0 flex-1 truncate whitespace-nowrap text-left text-xs font-semibold" onClick={event => { event.stopPropagation(); selectCandidate(candidate.id) }}>{pointRowLabel(candidate, index)}</button>
        </div>
        <details className="mt-1 text-xs" onClick={event => event.stopPropagation()}><summary className="cursor-pointer whitespace-nowrap">상세 정보</summary>
          <div className="mt-1">{candidate.label}{(candidate.groupedCount ?? 1) > 1 ? ` · ${candidate.groupedCount}개 묶음` : ''}</div>
          <div className="mt-1">{candidate.peakLuminanceNit !== undefined ? `추정 휘도 ${candidate.peakLuminanceNit.toExponential(3)} nit` : candidate.observerEvidence ? '경로 검출 · 광량 미평가' : `상대 Priority · ${riskPriority(candidate.relativeStrength)}`}</div>
        <div className="mt-1 text-xs text-muted-foreground">
          Point 위치 ({candidate.center.map(coordinate).join(', ')}) mm
        </div>
        {candidate.observerEvidence ? <div className="mt-1 text-xs">직광 {candidate.observerAngles?.reduce((sum, angle) => sum + angle.directCount, 0) ?? candidate.observerEvidence.directCount} · 반사광 {candidate.observerAngles?.reduce((sum, angle) => sum + angle.reflectedCount, 0) ?? candidate.observerEvidence.reflectedCount}</div> : null}
        {candidate.peakDirectLuminanceNit !== undefined ? <div className="mt-1 text-xs">성분 최대 · 직광 {candidate.peakDirectLuminanceNit.toExponential(2)} nit · 반사 {candidate.peakReflectedLuminanceNit?.toExponential(2)} nit</div> : null}
        {candidate.observerEvidence && candidate.representativePath ? <div className="mt-1 flex items-center gap-1 text-xs">대표 경로 · {candidate.representativePath.length === 2 ? '직광' : `반사 ${candidate.representativePath.length-2}회`}<HelpTooltip label="직광 분류 도움말">직광은 현재 설정된 발광면에서 관찰자까지 반사 없이 도달한 경로입니다. 새 관찰 휘도 결과는 직광이 하나라도 확인된 표본·셀에서 직광 경로를 우선 보존합니다. 총 휘도에는 반사 성분도 포함되므로 대표 경로의 밝기와 같지 않습니다. 성분 최대는 후보 셀별 직광·반사 평균 휘도의 각각 최댓값이며 서로 다른 셀일 수 있으므로 둘을 더해 후보 최고 휘도로 해석하지 마세요. 확산판 등가 광원의 직광·반사 분류는 실물 LED 기준 분류와 다를 수 있습니다. 직광 0은 표본에서 찾지 못했다는 뜻이며 직광이 없다는 증거가 아닙니다. 이전 저장 결과는 재실행해야 새 분류를 적용합니다.</HelpTooltip></div> : null}
        {candidate.observerEvidence && (candidate.groupedCount ?? 1) > 1 && !candidate.observerAngles ? <div className="mt-1 text-xs text-amber-700 dark:text-amber-400">각도별 묶음 정보 없음 · Preview 재실행 필요</div> : null}
        {candidate.observerAngles && candidate.observerAngles.length > 1 ? <details className="mt-1 text-xs"><summary className="cursor-pointer">검출 각도 · {candidate.observerAngles.length}방향</summary><div className="mt-1 max-h-32 overflow-auto">{candidate.observerAngles.map((angle) => <div key={`${angle.horizontalDeg}:${angle.verticalDeg}`}>좌우 {angle.horizontalDeg}° · 상하 {angle.verticalDeg}° · 직광 {angle.directCount} · 반사광 {angle.reflectedCount}</div>)}</div></details> : null}
        {candidate.sampledPathCount > 0 ? (
          <div className="mt-1 text-xs text-muted-foreground">
            Sampled paths {candidate.sampledPathCount} · Reflections {' '}
            {candidate.minReflectionCount === candidate.maxReflectionCount
              ? candidate.minReflectionCount
              : `${candidate.minReflectionCount}–${candidate.maxReflectionCount}`}
            {' '}· 기준축 각도 {candidate.meanExitAngleDeg?.toFixed(1)}°
            {candidate.grazingPathCount > 0 ? ` · Grazing ${candidate.grazingPathCount}` : ''}
          </div>
        ) : null}

        </details>
      </article>
    )
  }


  const currentPathCheck = pathCheck && pathCheck.candidateId === selectedCandidate?.id &&
    samePreviewSignature(pathCheck.signature, previewInputSignature) && pathCheck.pathIdentity === JSON.stringify(selectedCandidate.representativePath)
    ? pathCheck : null

  const exportPreviewReport = () => {
    if (!previewResult) return
    const workbook = createExcelWorkbook([
      { name: '실행 요약', rows: [
        ['항목', '값'],
        ['Run ID', previewResult.run_id],
        ['광원 추적 Ray', previewResult.total_rays],
        ['관찰 측정 기준', observerSummary?.measure],
        ['관찰 탐색 완료', observerSummary?.complete],
        ['완료 표본', observerSummary?.attempted_count],
        ['계획 표본', observerSummary?.planned_count],
        ['표시 최대 반사', displayFilter.maxReflections],
        ['표시 최소 휘도 (nit)', displayFilter.minNit],
        ['표시 최소 상대값 (%)', displayFilter.minBrightnessRatio * 100],
        ['상위 표시 (%)', displayFilter.topPercent ?? 100],
      ] },
      { name: '시야각별 검출 결과', rows: [
        ['좌우 (°)', '상하 (°)', '직광', '반사광', '최고 휘도 (nit)'],
        ...(observerSummary?.views ?? []).map(view => [view.horizontal_deg, view.vertical_deg,
          view.direct_count, view.reflected_count, view.peak_luminance_nit]),
      ] },
      { name: '방향별 유출 광속', rows: [
        ['기준 방향', '최소 각도 (°)', '최대 각도 (°)', 'Rays', '광속 (lm)'],
        ...(angularSummary?.bins ?? []).map(bin => [angularSummary?.direction,
          bin.min_deg, bin.max_deg, bin.count, bin.flux_lumen]),
      ] },
      { name: '위치별 검출점', rows: [
        ['ID', '이름', 'X (mm)', 'Y (mm)', 'Z (mm)', '셀 수', '최고 휘도 (nit)', '대표 좌우 (°)', '대표 상하 (°)'],
        ...rawCandidates.map(candidate => [candidate.id, candidate.label, ...candidate.center,
          candidate.cellCount, candidate.peakLuminanceNit,
          candidate.observerEvidence?.horizontalDeg, candidate.observerEvidence?.verticalDeg]),
      ] },
    ])
    const url = URL.createObjectURL(workbook)
    const link = document.createElement('a')
    link.href = url
    link.download = cadExportFilename(activeCad?.displayName || scene?.metadata.source_file, 'xlsx')
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  // Temporary developer console export.
  useEffect(() => installAiReviewExport(() => {
    const preview = leakPreviewStore.getState()
    const workspace = workspaceStore.getState()
    const activeCase = workspace.cadCases.find(item => item.caseId === workspace.activeCadCaseId)
    let currentRequest: RayTraceRequest | null = null
    let requestError: string | null = null
    try {
      if (!selectedCandidate) throw new Error('선택된 Leak Point 없음')
      currentRequest = candidateValidationRequest(selectedCandidate)
    } catch (error) { requestError = String(error) }
    return {
      caseId: workspace.activeCadCaseId, scene: scene ?? null,
      preview: { result: preview.result, runSignature: preview.runSignature, currentSignature: previewInputSignature,
        inputMatches: Boolean(preview.result && preview.runSignature && samePreviewSignature(preview.runSignature, previewInputSignature)),
        selectedPoint: selectedCandidate ?? null,
        settings: { observer: preview.observer, detectionMode: preview.detectionMode, sourceMode: preview.sourceMode,
          sourceEmitterIds: preview.sourceEmitterIds, sourceFaceIds: preview.sourceFaceIds, sourceComponentIds: preview.sourceComponentIds,
          quality: preview.quality, directions: preview.directions, blockers: preview.blockers, ignoreAreas: preview.ignoreAreas,
          points: preview.points, candidates: preview.candidates, selectedObservation: preview.selectedObservation } },
      currentRequest, requestError, pathValidation: currentPathCheck,
      forward: { jobId: workspace.activeRayTraceJobId,
        savedResult: workspace.restoredRayTraceResult ?? activeCase?.latestResult ?? null },
    }
  }, apiClient))

  const prepareFrontCorner = () => {
    if (!scene) return
    const state = workspaceStore.getState()
    try {
      const result = buildFrontCorner({
        scene, materials: state.materialAssignments, roiSize: cornerSize,
        excluded: [...state.excludedComponentIds, ...state.deletedComponentIds],
        transform: createLeakPreviewPointTransform(scene, state.transformRules),
      })
      if (!result.roi.components.length) throw new Error('ROI 안에 해석할 CAD 면이 없습니다.')
      for (const scope of state.roiScopes) {
        if (scope.scopeId === frontCornerLabel) actions.removeRoiScope(scope.id)
        else if (scope.active) actions.setRoiScopeActive(scope.id, false)
      }
      for (const emitter of state.emitters) {
        if (emitter.enabled && emitter.emitter_id !== frontCornerEmitterId) actions.setEmitterEnabled(emitter.emitter_id, false)
      }
      for (const receiver of state.receivers) {
        if (receiver.enabled && receiver.receiver_id !== frontCornerReceiverId) actions.setReceiverEnabled(receiver.receiver_id, false)
      }
      actions.addRoiScope(result.roi)
      actions.upsertEmitter(result.emitter)
      actions.upsertReceiver(result.receiver)
      const warning = result.interference.length > 0
      setCornerFeedback({
        warning,
        text: warning ? `Receiver 간섭 확인 필요 · ${result.interference.join(', ')}` : 'ROI · Emitter · Receiver 생성 완료',
      })
    } catch (error) {
      setCornerFeedback({ text: error instanceof Error ? error.message : String(error), warning: true })
    }
  }
  const hasFrontCorner = emitters.some(emitter => emitter.emitter_id === frontCornerEmitterId) &&
    receivers.some(receiver => receiver.receiver_id === frontCornerReceiverId)

  if (!scene) {
    return (
      <div className="rounded-lg border border-dashed border-border p-4 text-center text-sm text-muted-foreground">
        먼저 Model Import에서 전체 세트 CAD를 불러오세요.
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {currentPathCheck ? <Dialog open={pathCheckOpen} onOpenChange={setPathCheckOpen}>
        <DialogContent ref={pathCheckContent} tabIndex={-1} onOpenAutoFocus={event => { event.preventDefault(); pathCheckContent.current?.focus() }} className="max-h-[85vh] overflow-y-auto sm:max-w-2xl" aria-describedby={undefined}>
          <DialogHeader><DialogTitle className="flex items-center gap-1">경로 검증 결과<HelpTooltip label="경로 검증 결과 도움말">경로 조건 검사는 저장된 경로의 형상·광원·센서 조건을 확인합니다. 순방향 재생은 별도 진단용 1 Ray 결과입니다. 조건 통과만으로 실제 순방향 검출이나 실물 광량 일치를 판정하지 않습니다. 결과 창을 닫은 뒤 검증 결과 보기로 다시 열 수 있습니다.</HelpTooltip></DialogTitle></DialogHeader>
          <div role="status" className="text-sm">{currentPathCheck.valid ? '경로 조건 통과' : '경로 조건 실패'} · {currentPathCheck.reason}</div>
          <ValidationNextStep advice={pathValidationAdvice(currentPathCheck.valid,currentPathCheck.reason)} label="경로 검증 다음 단계" />
          {currentPathCheck.replay ? <ForwardPathReplayResult report={currentPathCheck.replay} defaultOpen /> :
            <div role="alert" className="flex items-center gap-1 text-sm text-amber-700">순방향 재생 결과 없음 · 재생 판정 불가<HelpTooltip label="순방향 재생 결과 누락 도움말">서버 응답에 forward_replay 결과가 없습니다. 경로 조건 통과와 재생 성공은 다릅니다. 실행 중인 서버가 최신 코드인지와 API 응답·오류를 확인한 뒤 경로 검증을 다시 실행하세요. Git 업데이트만으로 이미 실행 중인 서버나 배포 EXE가 갱신되지는 않습니다.</HelpTooltip></div>}
          <Button variant="outline" onClick={() => setPathCheckOpen(false)}>닫기</Button>
        </DialogContent>
      </Dialog> : null}
      <div className="sticky top-0 z-20 space-y-2 rounded-lg bg-background/95 pb-2 backdrop-blur-sm">
        <PreviewRunStatus busy={isRunning} validating={validatingCandidateId !== null} message={queryError ?? inputChangeMessage ?? (message || (!hasPreviewSource && !previewResult ? '광원 미설정' : ''))}
          progress={job?.progress} terminal={terminalStatus} failed={Boolean(queryError) || activeJob?.status === 'failed' || message.includes('실패')}
          phase={isPreparing || isFinalizing ? job?.phase_detail : isRunning ? `${job?.phase_detail ?? '계산 대기'} · ${(job?.processed_rays ?? 0).toLocaleString()} / ${(job?.total_rays ?? 0).toLocaleString()} 표본` : undefined}>
          {!previewResult || isRunning ? <div className="text-xs">Compute Device · {rayTraceConfig.compute_backend === 'gpu_cuda' ? 'NVIDIA GPU 요청' : 'CPU'}</div> : null}
          {!isRunning && previewResult && resultRestored ? <div role="status" className="text-xs text-muted-foreground">저장된 Preview 결과</div> : null}
          {!isRunning && previewResult ? <ComputeExecutionStatus compact configuredBackend={previewResult.config.compute_backend ?? 'cpu'}
          performance={(previewResult.metrics._performance_summary ?? {}) as Record<string, unknown>} /> : null}
          {!isRunning && observerSummary ? <ComputeExecutionStatus compact samplingScope="observer" configuredBackend={observerSummary.requested_backend ?? 'cpu'} performance={observerSummary.performance ?? { compute_execution_state: 'cpu' }} /> : null}
          {queryError ? <div className="space-y-1 text-xs text-destructive"><Button size="sm" variant="outline" onClick={() => void jobQuery.refetch()}>상태 다시 조회</Button></div> : null}
        </PreviewRunStatus>
      </div>
      {caseComparison && scene && selectedCandidate?.observerEvidence && <ObserverCaseComparison
        candidate={{ ...selectedCandidate, observerEvidence: selectedCandidate.observerEvidence }}
        scene={scene} source={snapshotLeakPreviewProjectState()} onClose={() => setCaseComparison(false)} />}
      {diagnosticsTarget && createPortal(
        <div className="space-y-1">
          <div className="text-xs">{selectedCandidate ? pointRowLabel(selectedCandidate, candidateIndices.get(selectedCandidate.id) ?? 0) : 'Preview Point 선택 없음'}</div>
          <div className="flex flex-wrap gap-1">
            <Button size="sm" variant="outline" disabled={previewInputsChanged || !selectedCandidate?.observerEvidence || !selectedCandidate.representativePath || isRunning || validatingCandidateId !== null} onClick={() => { if (selectedCandidate) void validateCandidatePath(selectedCandidate) }}>{validatingCandidateId ? <LoaderCircle role="img" aria-label="경로 검증 진행 중" className="animate-spin motion-reduce:animate-none" /> : null}경로 검증</Button>
            <Button size="sm" variant="outline" disabled={previewInputsChanged || !selectedCandidate?.observerEvidence || isRunning || validatingCandidateId !== null} onClick={() => { if (selectedCandidate) try { setDiagnosticMessage(''); setComparisonRequest(candidateValidationRequest(selectedCandidate)) } catch (error) { setDiagnosticMessage(`광량 비교 실패: ${String(error)}`) } }}>광량 비교</Button>
            {currentPathCheck ? <Button size="sm" variant="outline" onClick={() => setPathCheckOpen(true)}>검증 결과 보기</Button> : null}
          </div>
          {diagnosticMessage && <div role="status" className="text-xs">{diagnosticMessage}</div>}
        </div>,
        diagnosticsTarget,
      )}
      {comparisonRequest ? <SensorComparisonDialog key={`${scene?.metadata.scene_token}:${activeCadCaseId}`} request={comparisonRequest} onClose={() => setComparisonRequest(null)} /> : null}
      <CollapsibleSection title="광원 설정" defaultOpen={false} help={
          <HelpTooltip label="Preview 광원 도움말">
            Body 선택은 실제 CAD 표면을 면적에 따라 샘플링하고 양면 Lambertian 분포로 방출합니다. 외접 사각 Plane은 생성하지 않습니다. 광원으로 사용해도 부품 재질이 투과 모델로 바뀌지는 않습니다.
            기존 Emitter 사용은 Ray Tracing에 등록된 활성 광원을 선택해 Face·Body·DATUM, 출력, 방향과 Aim을 재사용합니다.
            Preview의 품질 설정에 맞춰 광선 수만 배분하며 원본 설정은 변경하지 않습니다.
            CAD Face를 다시 선택하면 기존 선택을 유지하여 추가·해제할 수 있습니다.
          </HelpTooltip>
      }>
        <div className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted/25 p-1">
          {(['face', 'body'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              disabled={isRunning || pickingTarget === 'source'}
              className={cn(
                'rounded-md px-2 py-1.5 text-sm font-medium transition-colors',
                sourceMode === mode ? 'bg-primary text-primary-foreground' : 'hover:bg-muted',
              )}
              onClick={() => setSourceMode(mode)}
            >
              {mode === 'face' ? 'CAD Face' : 'Body'}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Button
            variant={pickingTarget === 'source' ? 'default' : 'outline'}
            disabled={isRunning || sourceMode === 'emitters'}
            onClick={() => {
              if (pickingTarget === 'source') {
                void finishFaceSelection()
                return
              }
              finishIgnoreAreaSelection()
              finishBlockerAreaSelection()
              actions.setRoiBoxSelectionArmed(false)
              if (sourceMode === 'face') {
                actions.setFaceSelection(sourceFaceIds, [...new Set(sourceFaceIds.flatMap((faceId) => {
                  const componentId = scene.mesh.face_component_ids[faceId]
                  return componentId == null ? [] : [componentId]
                }))])
                actions.setEmitterSelectionTarget('surface')
              } else {
                actions.setSelectedComponentIds(sourceComponentIds)
              }
              actions.setEmitterFaceSelectionArmed(sourceMode === 'face')
              setPickingTarget('source')
              setMessage(`3D Viewer에서 광원 ${sourceMode === 'face' ? 'CAD Face' : 'Body'}를 선택한 뒤 선택 완료를 누르세요.`)
            }}
          >
            {sourceMode === 'face' ? <LocateFixed /> : <Cuboid />}
            {pickingTarget === 'source' ? '선택 완료' : sourceMode === 'emitters' ? 'CAD 선택' : `${sourceMode === 'face' ? 'CAD Face' : 'Body'} 선택`}
          </Button>
          <Button
            disabled={isRunning || availableEmitters.length === 0 || pickingTarget === 'source'}
            variant={sourceMode === 'emitters' ? 'default' : 'outline'}
            onClick={() => {
              setSourceEmitters(availableEmitters.map((emitter) => emitter.emitter_id))
              clearDetection()
              setMessage(`Ray Tracing Emitter ${availableEmitters.length}개를 사용합니다.`)
            }}
          >
            기존 Emitter 사용
          </Button>
        </div>
        <div className="rounded-md bg-muted/45 px-2.5 py-2 text-xs">
          등록된 광원 {sourceMode === 'emitters'
            ? <>Emitter <strong>{selectedEmitters.length}</strong>개</>
            : sourceMode === 'body'
            ? <><strong>Body {sourceComponentIds.length}</strong>개 · Lambertian · 양면</>
            : <>CAD Face <strong>{sourceCadFaceCount}</strong>개</>}
        </div>
        {sourceMode === 'emitters' ? <CollapsibleSection title="등록 광원 목록" count={availableEmitters.length} defaultOpen={false}><fieldset className="space-y-1" disabled={isRunning}>
          {availableEmitters.map((emitter) => <label key={emitter.emitter_id} className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={sourceEmitterIds.includes(emitter.emitter_id)}
              onChange={(event) => setSourceEmitters(event.currentTarget.checked
                ? [...sourceEmitterIds, emitter.emitter_id]
                : sourceEmitterIds.filter((id) => id !== emitter.emitter_id))} />
            {rayObjectDisplayName('emitter', emitter.emitter_id)}
          </label>)}
        </fieldset></CollapsibleSection> : null}
        {sourceMode === 'emitters' && sourceEmitterIds.length > selectedEmitters.length
          ? <div role="alert" className="text-xs text-amber-700 dark:text-amber-400">삭제·비활성화된 Emitter가 있습니다. 기존 Emitter 사용을 다시 눌러 선택하세요.</div> : null}
      </CollapsibleSection>
      <CollapsibleSection title="관찰 방향" defaultOpen={false} help={
            <HelpTooltip label="관찰 방향 도움말">유출 방향: Ray Tracing에서 선택한 CPU 또는 GPU를 사용하며, GPU 선택 시 교차 판정은 CUDA BVH, 방향·광량 집계는 CPU에서 수행합니다. 모델 전체의 경계 상자를 최종적으로 벗어나는 광선을 선택 축 기준 0~90°로 집계합니다. 반구 반경이나 화면 카메라에 의존하지 않습니다. 검출 각도와 집계는 경계 상자 출구를 기준으로 하며, 점은 마지막 유출 구간의 실제 출발 위치에 표시합니다. 이전 결과에 출발 위치가 없으면 기존 경계 위치를 사용합니다. 광선 수와 최대 반사 횟수에 따라 미약한 빛샘을 놓칠 수 있습니다.</HelpTooltip>
      }>
        <div className="grid grid-cols-3 gap-1.5">
          {previewDirectionOptions.map((option) => {
            const selected = directions.includes(option.id) && !cornerSelected
            return (
              <Button
                key={option.id}
                size="sm"
                variant={selected ? 'default' : 'outline'}
                aria-pressed={selected}
                disabled={isRunning}
                onClick={() => { setCornerSelected(false); toggleDirection(option.id) }}
              >
                {option.label} <span className="text-[10px] opacity-70">{option.axis}</span>
              </Button>
            )
          })}
          <Button size="sm" className="col-span-3" variant={cornerSelected ? 'default' : 'outline'}
            aria-pressed={cornerSelected} disabled={isRunning} onClick={() => setCornerSelected(true)}>
            {frontCornerLabel}
          </Button>
        </div>
        {cornerSelected ? <div className="mt-2 space-y-2">
          <div className="flex items-center gap-2 text-xs">
            <label className="flex items-center gap-2">ROI 한 변 (mm)
              <NumberInput aria-label="코너 ROI 한 변 (mm)" className="h-8 w-24 rounded border border-border px-2"
                value={cornerSize} min={1} onValueChange={setCornerSize} />
            </label>
            <HelpTooltip label="정면 코너 도움말">DP와 Cell에 재질을 지정하세요. STEP +Y가 상단, +Z가 정면, +X가 우측입니다. ROI로 DP 발광면을 자르고 전체 CAD에서 광선을 추적합니다. 생성 시 기존 ROI와 광원·Receiver를 비활성화합니다. 재생성하면 코너의 수동 수정값을 교체합니다. Ray Tracing에서 Emitter·Aim·Receiver를 편집할 수 있습니다.</HelpTooltip>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={isRunning} onClick={prepareFrontCorner}>{hasFrontCorner ? '재생성' : '자동 생성'}</Button>
            {hasFrontCorner ? <Button size="sm" variant="outline" onClick={onOpenPrecision}>정밀해석 편집</Button> : null}
          </div>
          {cornerFeedback ? <div className="text-xs" role={cornerFeedback.warning ? 'alert' : 'status'}>{cornerFeedback.text}</div> : null}
        </div> : null}
      </CollapsibleSection>
      <CollapsibleSection title="관찰 설정" defaultOpen={false}>
        {detectionMode === 'escape_directions' ? <div className="space-y-2 rounded-lg border border-border p-2">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1 text-sm font-semibold">시야각 역추적
            <HelpTooltip label="시야각 역추적 도움말">선택한 방향을 정면 0°로 놓은 평행 관찰 검사입니다. 후면 -Z에서는 좌우 +가 +X, 상하 +가 +Y 방향입니다. 입력 범위는 ±89.9°입니다. 주변 범위는 좌우·상하 각각 ±값이며 중심·끝점과 지정 간격을 검사합니다. 반사점마다 광원 연결과 다중 반사 경로를 탐색하고 실제 발광·반사·BSDF 방향 조건을 확인합니다. 역추적은 Ray Tracing에서 선택한 CPU/GPU를 사용합니다. GPU는 CAD 교차 판정을 배치 처리하며 발광·반사·BSDF 경로 검사는 CPU에서 수행합니다. 결과의 역추적 Compute 상태와 CUDA 성공 수를 확인하세요. 경로 탐색의 경로 수는 lm·nit가 아닙니다. 관찰 휘도 모드는 별도 확률 가중치로 셀 평균 nit를 추정합니다. 해상도와 셀 반복을 높이면 좁은 틈을 찾는 데 도움이 되지만 미검출은 빛샘 없음의 증명이 아닙니다. 미지정 재질은 Preview 기본 재질을 사용합니다. ROI에는 관찰 조건을 저장하며 일반 정밀해석 Receiver는 같은 방향의 모델 외부 관찰 평면에 생성되는 유한 면적 수광기입니다. 이 ROI가 활성화된 정밀해석은 외부 차폐·반사 경로를 유지하기 위해 전체 CAD를 사용합니다.</HelpTooltip>
          </span>
          <label className="flex items-center gap-1 text-xs"><input aria-label="시야각 역추적 사용" type="checkbox" checked={observer.enabled} disabled={isRunning} onChange={(event) => setObserver({ enabled: event.currentTarget.checked, ...(!event.currentTarget.checked ? { search_mode: 'preview' as const } : {}) })} />ON</label>
        </div>
        {observer.enabled ? <>
          <label className="block space-y-1 text-xs"><span className="flex items-center gap-1">검출 기준<HelpTooltip label="관찰 휘도 도움말">관찰 휘도는 평행 관찰 영상의 셀 평균 추정값(nit)입니다. 광원 출력, 반사율, BSDF와 샘플 확률을 반영합니다. 기본 필터 0.01 nit는 탐색용 설정이며 육안 가시성 표준이 아닙니다. 실제 광원·재질 보정과 투과 모델은 별도 검증이 필요합니다. 경로 탐색은 기존 방향 조건 검사이며 밝기가 아닙니다. 미지원 Aim·배광은 오류로 알리며 다른 광원으로 대체하지 않습니다.</HelpTooltip></span><select aria-label="역추적 검출 기준" className="h-8 w-full rounded border border-border bg-background px-2" disabled={isRunning} value={observer.measurement ?? 'paths'} onChange={(event) => setObserver({ measurement: event.currentTarget.value as 'paths' | 'radiance' })}><option value="paths">경로 탐색 (검출 수)</option><option value="radiance">관찰 휘도 (nit)</option></select></label>
          {observer.measurement === 'radiance' ? <label className="block space-y-1 text-xs"><span>검출 최소 휘도 (nit)</span><NumberInput aria-label="최소 관찰 휘도 (nit)" className="h-8 w-full rounded border border-border bg-background px-2" value={observer.min_luminance_nit ?? .01} min={0} step={.01} disabled={isRunning} onValueChange={(value) => setObserver({ min_luminance_nit: Math.max(0, value) })} /></label> : null}
          <label className="flex items-center gap-1 text-xs"><input aria-label="각도 중간 탐색" type="checkbox" checked={observer.refine_angles ?? false} disabled={isRunning} onChange={(event) => setObserver({ refine_angles: event.currentTarget.checked })} />각도 중간 탐색<HelpTooltip label="각도 중간 탐색 도움말">검출이 0인 영역도 포함해 각도 간격을 절반으로 나눕니다. 방향 수와 계산량이 증가하며 더 좁은 각도의 미검출을 없애는 보장은 아닙니다.</HelpTooltip></label>
          <div className="block space-y-1 text-xs"><span className="flex items-center gap-1">각도 영역<HelpTooltip label="180도 전체 영역 도움말">선택한 도면 기준 방향을 중심으로 좌우 −90°~+90°, 상하 −90°~+90°의 반구를 검사합니다. 극점은 한 번만 검사합니다. 각도 간격 이하로 균등 분할하며 기본 간격은 15°입니다. 연속된 모든 각도를 검사하는 것은 아니므로 간격 사이의 좁은 빛샘은 놓칠 수 있습니다.</HelpTooltip></span><select aria-label="각도 영역" className="h-8 w-full rounded border border-border bg-background px-2" disabled={isRunning} value={observer.coverage ?? 'local'} onChange={(event) => setObserver({ coverage: event.currentTarget.value as 'local' | 'hemisphere', step_deg: event.currentTarget.value === 'hemisphere' ? 15 : 1 })}><option value="local">지정 각도 주변</option><option value="hemisphere">180° 전체 영역</option></select></div>
          {observer.coverage !== 'hemisphere' ? (
          <div className="grid grid-cols-2 gap-2">
            {([
              ['horizontal_deg', '좌우 시야각 (°)', -89.9, 89.9, .1],
              ['vertical_deg', '상하 시야각 (°)', -89.9, 89.9, .1],
              ['range_deg', '주변 범위 (±°)', 0, 10, .1],
              ['step_deg', '각도 간격 (°)', .1, 90, .1],
            ] as const).filter(([key]) => key !== 'step_deg' || pairLocalAngleInputs).map(([key, label, min, max, step]) => <label key={key} className="space-y-1 text-xs">
              <span>{label}</span><NumberInput aria-label={label} className="h-8 w-full rounded border border-border bg-background px-2" value={observer[key]} min={min} max={max} step={step} disabled={isRunning}
                onValueChange={(value) => setObserver({ [key]: Math.max(min, Math.min(max, value)) })} />
            </label>)}
          </div>
          ) : null}
          {!pairLocalAngleInputs ? <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,7.5rem),1fr))] gap-2">
            <label className="space-y-1 text-xs">
              <span>각도 간격 (°)</span>
              <NumberInput aria-label="각도 간격 (°)" className="h-8 w-full rounded border border-border bg-background px-2"
                value={observer.step_deg} min={.1} max={90} step={.1} disabled={isRunning}
                onValueChange={value => setObserver({ step_deg: Math.max(.1, Math.min(90, value)) })} />
            </label>
          {observerPlan.fullDetail ? <label className="block space-y-1 text-xs"><span className="flex items-center gap-1">검사 간격 (mm)<HelpTooltip label="전체 정밀 검색 간격 도움말">관찰 평면의 가로·세로 검사 간격입니다. 모델 전체를 이 간격 이하의 격자로 검사합니다. 경로 탐색은 두 위치와 광원 투영 표본을, 관찰 휘도는 칸마다 선택한 8~64개의 계층화 표본을 사용합니다. 휘도 계산에는 투영 표본을 그대로 광량으로 합산하지 않습니다. 각도가 많아도 간격을 넓히지 않습니다. 작게 지정할수록 계산량이 증가하며 좁은 틈의 검출을 보장하지 않습니다.</HelpTooltip></span><NumberInput aria-label="전체 정밀 검사 간격 (mm)" className="h-8 w-full rounded border border-border bg-background px-2" value={observer.spacing_mm ?? 2} min={.1} max={100} disabled={isRunning} onValueChange={(value) => setObserver({ spacing_mm: Math.max(.1, Math.min(100, value)) })} /></label> : null}
          </div> : null}
          {!observerPlan.fullDetail ? <div className="space-y-1">
            <span className="flex items-center gap-1 text-xs font-medium">검사 수준<HelpTooltip label="역추적 검사 수준 도움말">각도 수와 광원 수에 맞춰 해상도·셀 반복을 자동 배분합니다. 빠르게는 위치 탐색, 기본은 일반 확인, 세밀하게는 추가 탐색용입니다. 등급은 정확도 보장이 아니며 미검출은 빛샘 없음의 판정이 아닙니다. 각도 간격은 임의로 바꾸지 않습니다.</HelpTooltip></span>
            <div className="grid grid-cols-3 gap-1">{([['fast', '빠르게'], ['balanced', '기본'], ['fine', '세밀하게']] as const).map(([sampling, label]) => <Button key={sampling} size="sm" variant={(observer.sampling ?? 'manual') === sampling ? 'default' : 'outline'} aria-pressed={(observer.sampling ?? 'manual') === sampling} disabled={isRunning} onClick={() => setObserver({ sampling })}>{label}</Button>)}</div>
          </div> : null}
          {observerPlan.fullDetail && observer.measurement === 'radiance' ? <label className="block space-y-1 text-xs"><span className="flex items-center gap-1">셀 반복<HelpTooltip label="정밀 휘도 반복 도움말">모든 관찰 셀에 8~64개의 계층화 표본을 배정합니다. 16회는 공간·각도 간격을 바꾸지 않고 표본 수를 두 배로 늘립니다. 0 검출 셀도 검사하며, 양수 표본만 따로 평균하지 않습니다. 좁은 틈을 반드시 검출한다는 보장은 없고 예산 초과 시 실행을 막습니다.</HelpTooltip></span><select aria-label="정밀 휘도 셀 반복" className="h-8 w-full rounded border border-border bg-background px-2" disabled={isRunning} value={observerPlan.samples_per_cell} onChange={event => setObserver({samples_per_cell:Number(event.currentTarget.value)})}><option value={8}>8회</option><option value={16}>16회</option><option value={32}>32회</option><option value={64}>64회</option></select></label> : null}
          {!observerPlan.error ? <div className="text-xs text-muted-foreground">{observerPlan.fullDetail ? '전체 정밀 검색' : observer.sampling && observer.sampling !== 'manual' ? '자동 배분' : '직접 설정'} · {observerPlan.views}방향 · 예상 표본 {observerPlan.plannedCount.toLocaleString()}개</div> : <div className="space-y-1">{(observerPlan.views > 121 || observer.coverage === 'hemisphere') ? <Button size="sm" variant="outline" disabled={isRunning} onClick={() => setObserver({ step_deg: observerPlan.suggestedStep })}>간격 자동 조정 · {observerPlan.suggestedStep}°</Button> : null}</div>}
          {!observerPlan.fullDetail ? <details className="rounded-md border border-border p-2">
            <summary className="cursor-pointer text-xs font-medium">고급 설정</summary>
            <div className="mt-2 space-y-2">
              <label className="flex items-center gap-1 text-xs"><input aria-label="역추적 직접 설정" type="checkbox" checked={(observer.sampling ?? 'manual') === 'manual'} disabled={isRunning} onChange={(event) => setObserver({ sampling: event.currentTarget.checked ? 'manual' : 'balanced', resolution: observerPlan.resolution, samples_per_cell: observerPlan.samples_per_cell })} />직접 설정<HelpTooltip label="역추적 샘플링 도움말">해상도/축은 모델 투영 영역의 가로·세로 격자 수입니다. 셀 반복은 각 칸에서 검사할 위치 수로, 경로 탐색의 첫 검사는 중심이고 추가 검사는 칸 안의 다른 위치입니다. 관찰 휘도는 칸을 나눈 계층화 무작위 표본으로 픽셀 평균을 추정합니다. 해상도를 두 배로 하면 격자 표본은 네 배, 반복을 두 배로 하면 두 배가 됩니다.</HelpTooltip></label>
              <div className="grid grid-cols-2 gap-2">{([['resolution', '해상도 / 축', 8, 256], ['samples_per_cell', '셀 반복', 1, 16]] as const).map(([key, label, min, max]) => <label key={key} className="space-y-1 text-xs"><span>{label}</span><NumberInput aria-label={label} className="h-8 w-full rounded border border-border bg-background px-2" value={observerPlan[key]} min={min} max={max} disabled={isRunning || (observer.sampling ?? 'manual') !== 'manual'} onValueChange={(value) => setObserver({ [key]: Math.round(Math.max(min, Math.min(max, value))) })} /></label>)}</div>
            </div>
          </details> : <div className="text-xs">정밀 CAD · 최대 반사 {rayTraceConfig.max_depth}회 · 실제 지정 재질</div>}
          <div className="flex gap-1"><Button size="sm" variant="outline" disabled={isRunning} onClick={() => setObserver({ coverage: 'local', horizontal_deg: 85, vertical_deg: 0, range_deg: 4, step_deg: 2 })}>좌우 극각</Button>
            <Button size="sm" variant="outline" disabled={isRunning} onClick={() => setObserver({ coverage: 'local', horizontal_deg: 0, vertical_deg: 85, range_deg: 4, step_deg: 2 })}>상하 극각</Button></div>
        </> : null}
        </div> : null}
        <div className="space-y-2 rounded-lg border border-border p-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-1 text-sm font-semibold">검색 모드<HelpTooltip label="Preview 검색 모드 도움말">전체 정밀 검색은 ROI를 적용하지 않고 전체 정밀 CAD와 지정 재질·BSDF로 관찰 경로를 찾습니다. 미지정 면은 흡수체로 처리합니다. 지정 검사 간격을 유지하며 경로 탐색은 두 위치, 관찰 휘도는 선택한 8~64개의 계층화 위치를 사용합니다. 각도 수에 따라 검사 간격을 넓히지 않습니다. Preview Quality의 광원 추적 표본은 별도로 계산합니다. 긴 계산은 중단할 수 있고 완료된 부분 결과를 확인할 수 있습니다. 경로 검출 수는 lm·nit가 아니며 광량 정밀해석과 구분합니다.</HelpTooltip></span>
          <span className="text-xs text-muted-foreground">
            {observerPlan.fullDetail ? `${previewQualityLabel[quality].split(' · ')[0]} · ${rayTraceConfig.max_depth} Reflections` : previewQualityLabel[quality]}
          </span>
        </div>
        <select aria-label="Preview 검색 모드" className="h-8 w-full rounded border border-border bg-background px-2 text-xs" value={observer.search_mode ?? 'preview'} disabled={isRunning} onChange={(event) => { const full = event.currentTarget.value === 'full_detail'; setObserver({ search_mode: full ? 'full_detail' : 'preview', ...(full ? { enabled: true } : {}) }) }}><option value="preview">Preview</option><option value="full_detail">전체 정밀 검색</option></select>
        <div className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-muted/25 p-1">
          {(['fast', 'balanced', 'deep'] as LeakPreviewQuality[]).map((value) => (
            <button
              key={value}
              type="button"
              disabled={isRunning}
              className={cn(
                'rounded-md px-2 py-1.5 text-sm font-medium transition-colors',
                quality === value ? 'bg-primary text-primary-foreground' : 'hover:bg-muted',
              )}
              onClick={() => setQuality(value)}
            >
              {observerPlan.fullDetail ? previewQualityLabel[value].split(' · ')[0] : previewQualityName[value]}
            </button>
          ))}
        </div>
        </div>
      </CollapsibleSection>
      <div className="space-y-2">
        {observer.enabled && detectionMode === 'escape_directions' && observerPlan.error && (
          <div role="alert" className="text-xs text-amber-700 dark:text-amber-400">{observerPlan.error}</div>
        )}
        {isRunning && jobId ? (
          <Button
            className="w-full"
            variant="destructive"
            disabled={stopMutation.isPending}
            onClick={() => void stopPreview()}
          >
            <StopCircle /> Preview Stop
          </Button>
        ) : (
          <Button className="w-full" disabled={cornerSelected || isRunning || !hasPreviewSource || (detectionMode === 'escape_directions' && observer.enabled && observerPlan.error !== null)} onClick={() => void runPreview()}>
            <Play /> {canResumePreview ? '휘도 역추적 이어 실행' : observerPlan.fullDetail && observer.enabled ? '전체 정밀 검색 시작' : 'Run Leak Preview'}
          </Button>
        )}
        {canResumePreview && !isRunning ? <div className="flex items-center gap-2 text-xs"><span>중단 지점 보관</span><HelpTooltip label="Preview 이어 실행 도움말">같은 입력이면 광원 추적 결과와 관찰 휘도 역추적의 각도·셀·집계 전 Ray 상태를 유지해 이어갑니다. 변경된 입력으로 실행하거나 다른 해석 시작, 서버 종료, 작업 이력 정리 시 보관 상태는 해제됩니다. 보관 중에는 계산 메모리를 유지합니다. 경로 탐색 모드는 대상이 아닙니다.</HelpTooltip><Button size="sm" variant="outline" onClick={() => void runPreview(true)}>Preview 처음부터</Button></div> : null}
        {!canResumePreview && !isRunning && previewResult ? <div className="flex items-center gap-2 text-xs">
          {job?.result_reused_from_job_id ? <span>완료 결과 재사용</span> : null}
          <Button size="sm" variant="outline" disabled={!hasPreviewSource || (detectionMode === 'escape_directions' && observer.enabled && observerPlan.error !== null)} onClick={() => void runPreview(true)}>다시 계산</Button>
          <HelpTooltip label="Preview 다시 계산 도움말">같은 입력이면 완료 결과를 불러옵니다. 다시 계산을 선택하면 Preview 계산을 새로 실행합니다.</HelpTooltip>
        </div> : null}
      </div>
      <CollapsibleSection title="Preview Report" open={reportOpen} onOpenChange={setReportOpen}
        help={<HelpTooltip label="Preview Report 도움말">Excel에는 현재 Case의 저장 결과와 표시 필터 설정을 내보냅니다. .bitsam은 프로젝트의 Preview 설정과 결과를 함께 저장합니다.</HelpTooltip>}>
        {observerSummary ? <div className="flex items-center gap-2 text-xs">
          <label className="flex items-center gap-1">Leak Point 표시
            <select className="h-7 rounded border bg-background px-1" value={pointViewMode} onChange={event => {
              const mode = event.currentTarget.value as typeof pointViewMode
              if (mode === 'selected' && observerViews.length && !observerViews.some(({ view }) => {
                const fixed = leakPreviewStore.getState().selectedPointView
                return fixed?.horizontal === view.horizontal_deg && fixed.vertical === view.vertical_deg
              })) {
                const { view } = observerViews[0]
                setHighlight({ kind: 'observer', horizontal: view.horizontal_deg, vertical: view.vertical_deg })
              }
              setPointViewMode(mode)
            }}><option value="all">전체</option><option value="current">현재 시야</option><option value="selected">선택 각도</option></select>
          </label>
          <HelpTooltip label="Leak Point 표시 도움말">가까운 영역에서 비슷한 경로를 따라온 표본은 대표 Point 한 개로 표시합니다. 전체는 검사 각도의 대표 Point를 함께 표시합니다. 현재 시야는 카메라에 가장 가까운 검사 각도를 사용하며 검사 간격 밖이면 점을 표시하지 않습니다. 선택 각도는 아래 결과 목록에서 고정합니다.</HelpTooltip>
        </div> : null}
        <div className="flex items-center justify-between rounded-md border border-amber-300/70 bg-amber-50/60 px-2.5 py-2 dark:border-amber-700/60 dark:bg-amber-950/20">
          <span className="text-xs font-semibold">Leak Visualization</span>
          <Button
            size="sm"
            variant={visualizationVisible ? 'default' : 'outline'}
            disabled={previewPointCount === 0}
            onClick={() => setVisualizationVisible(!visualizationVisible)}
          >
            {visualizationVisible ? <Eye /> : <EyeOff />}
            {visualizationVisible ? 'Hide' : 'Show'}
          </Button>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <label className="flex min-w-0 flex-1 items-center gap-2">
            <span className="whitespace-nowrap">Leak Point 크기</span>
            <input
              type="range"
              min={50}
              max={200}
              step={10}
              value={pointSizePercent}
              aria-valuetext={`${pointSizePercent}%`}
              onChange={event => setPointSizePercent(event.currentTarget.valueAsNumber)}
              className="min-w-0 flex-1 accent-amber-500"
            />
          </label>
          <span className="w-9 text-right tabular-nums">{pointSizePercent}%</span>
          <HelpTooltip label="Leak Point 크기 도움말">100%는 기본 크기입니다. 노란색 중심과 빛 번짐을 함께 조절하며 검출 결과와 광량에는 영향을 주지 않습니다.</HelpTooltip>
        </div>
        <LeakDisplayFilterControls
          filter={displayFilter}
          ranksByCount={observerSummary ? observerSummary.measure !== 'luminance_cd_m2' :
            !previewResult && detectionMode === 'escape_directions' && observer.enabled && observer.measurement !== 'radiance'}
          hasNit={observerSummary?.measure === 'luminance_cd_m2' || (
            !previewResult && detectionMode === 'escape_directions' &&
            observer.enabled && observer.measurement === 'radiance'
          )}
          peakNit={rawCandidates.reduce((peak, candidate) => Math.max(peak, candidate.peakLuminanceNit ?? 0), 0)}
          defaultMax={previewResult?.config.max_depth ?? rayTraceConfig.max_depth}
          shownPoints={previewPoints.length}
          totalPoints={rawPoints.length}
          shownCandidates={candidates.length}
          totalCandidates={rawCandidates.length}
          onChange={patch => {
            setDisplayFilter(patch)
            setCandidatePage(0)
            setGroupFilter('all')
            setExpandedGroups(new Set())
          }}
        />
        {observerSummary ? <CollapsibleSection title="시야각별 검출 결과" count={observerViews.length} defaultOpen={false}
          help={<HelpTooltip label="역추적 결과 도움말">경로 탐색의 검출 수는 방향 조건을 만족한 경로 수입니다. 관찰 휘도는 모델과 샘플링에 따른 셀 평균 추정값이며 실측 보정 전입니다. 휘도 모드의 직광·반사광 수는 필터 후 표시 셀의 양수 기여 표본 수입니다. 새 결과는 직광이 포함된 표본과 반사만 있는 표본을 구분하고, 대표 경로는 직광이 확인되면 직광을 우선 보존합니다. 전체 휘도는 직광·반사 기여를 모두 합산합니다. 기존 유출 광량에 합산하지 않습니다. 같은 경로의 다른 탐색 표본이 포함될 수 있습니다. 위치는 처음 보이는 CAD 면 또는 광원 면입니다. 검사 간격보다 좁은 틈과 샘플링되지 않은 반사 경로는 놓칠 수 있습니다. 최대 반사 횟수에서 끝난 경로가 있으면 반사 횟수를 높여 재검사할 수 있습니다.</HelpTooltip>}>
        <div className="text-xs">{observerSummary.complete ? '탐색 완료' : '중지 · 부분 결과'} · {observerSummary.attempted_count.toLocaleString()} / {observerSummary.planned_count.toLocaleString()} 경로 · 제외 {observerSummary.excluded_count.toLocaleString()}</div>
        <div className="text-xs">{observerSummary.path_classification_contract === 'direct_presence_priority_v1' ? '직광 포함' : '직광'} {observerSummary.direct_count.toLocaleString()} · {observerSummary.path_classification_contract === 'direct_presence_priority_v1' ? '반사만' : '반사광'} {observerSummary.reflected_count.toLocaleString()} · 반사 한도 종료 {observerSummary.depth_limited_count.toLocaleString()}</div>
        {observerSummary.path_validation_summary ? <div role={observerSummary.path_validation_summary.invalid ? 'alert' : 'status'} className="flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400">대표 경로 검증 · 실패 {observerSummary.path_validation_summary.invalid} · 가상 광원 {observerSummary.path_validation_summary.virtual_emitter}<HelpTooltip label="대표 경로 검증 도움말">현재 정밀 형상과 Block으로 대표 경로의 차폐·반사면·발광 위치를 CPU에서 다시 검사합니다. 실패한 경로는 후보에서 제외하고, 가상 발광면의 공중 좌표는 Leak 점으로 표시하지 않습니다. 유효한 관찰 면과 실제 외관의 틈·홀 위치는 서로 다르며, 외관 개구부 좌표를 확정했다는 뜻은 아닙니다.</HelpTooltip></div> : null}
        {observerSummary.measure === 'luminance_cd_m2' && observerSummary.path_classification_contract !== 'direct_presence_priority_v1' ? <div role="status" className="text-xs text-amber-700 dark:text-amber-400">이전 경로 분류 · Preview 재실행 필요</div> : null}
        {observerSummary.measure === 'luminance_cd_m2' ? <div role="status" className="text-xs text-amber-700 dark:text-amber-400">평행 관찰 휘도 추정 · 실측 미보정 · 투과 미포함</div> : null}
        {observerSummary.peak_luminance_before_threshold_nit !== undefined ? <div className="flex items-center gap-1 text-xs">필터 전 최고 {observerSummary.peak_luminance_before_threshold_nit.toExponential(3)} nit · 휘도 미달 제외 {observerSummary.filtered_count ?? 0}표본<HelpTooltip label="휘도 미검출 진단 도움말">완료된 셀 중 Allowed 영역을 제외한 뒤의 평균 휘도 최댓값이며, 최소 휘도 필터를 적용하기 전 값입니다. 0은 이번 표본에서 양수 기여를 얻지 못했다는 뜻입니다. 경로 탐색은 광원 투영 표본도 사용하지만 관찰 휘도는 균일 관찰 면적을 확률 적분하므로 좁은 틈은 경로가 있어도 표본에서 놓칠 수 있습니다. 경로 수를 nit로 바꾸거나 발견 경로를 광량에 강제로 더하지 않습니다.</HelpTooltip></div> : null}
        {observerSummary.display_truncated ? <div role="status" className="text-xs text-amber-700 dark:text-amber-400">표시 한도 초과 · 밝은 셀 우선 표시</div> : null}
        {observerSummary.views.some((view) => (view.display_stride ?? 1) > 1) ? <div role="status" className="text-xs">검출점 묶음 표시 · 검사 간격 유지<HelpTooltip label="검출점 묶음 표시 도움말">메모리를 제한하기 위해 가까운 표시 셀을 묶었습니다. 지정 간격으로 전체 검사를 수행하며 검출 경로 수는 유지합니다. 표시 위치는 묶인 표본의 평균이고 개별 틈이 한 후보로 합쳐질 수 있습니다.</HelpTooltip></div> : null}
        {observerSummary.measure === 'luminance_cd_m2' ? <label className="flex items-center justify-end gap-1 text-xs">정렬<select aria-label="시야각 결과 정렬" className="h-7 rounded border border-border bg-background px-1" value={observerSort} onChange={(event) => setObserverSort(event.currentTarget.value as 'brightness' | 'angle')}><option value="brightness">휘도 높은 순</option><option value="angle">각도순</option></select></label> : null}
          <div className="max-h-48 overflow-auto"><table aria-label="시야각 역추적 결과" className="w-full text-right text-xs"><thead><tr><th>좌우 / 상하 (°)</th><th>직광</th><th>반사광</th>{observerSummary.measure === 'luminance_cd_m2' ? <th>최고 (nit)</th> : null}</tr></thead><tbody>{observerViews.map(({view,index}) => <tr key={index} onClick={event => { if (!(event.target as HTMLElement).closest('button')) setHighlight({kind:'observer',horizontal:view.horizontal_deg,vertical:view.vertical_deg}) }} className={cn(highlight?.kind === 'observer' && highlight.horizontal === view.horizontal_deg && highlight.vertical === view.vertical_deg && 'bg-orange-500/20')}><td><button type="button" className="w-full py-1 text-right" aria-pressed={highlight?.kind === 'observer' && highlight.horizontal === view.horizontal_deg && highlight.vertical === view.vertical_deg} onClick={() => setHighlight({ kind: 'observer', horizontal: view.horizontal_deg, vertical: view.vertical_deg })}>{view.horizontal_deg} / {view.vertical_deg}</button></td><td>{view.direct_count}</td><td>{view.reflected_count}</td>{observerSummary.measure === 'luminance_cd_m2' ? <td>{view.peak_luminance_nit?.toExponential(2)}</td> : null}</tr>)}</tbody></table></div>
        {observerSummary.direct_count + observerSummary.reflected_count === 0 ? <div role="status" className="text-xs text-amber-700 dark:text-amber-400">{observerNoDetectionMessage(observerSummary)}</div> : null}
        </CollapsibleSection> : null}
        {angularSummary ? <CollapsibleSection title="방향별 유출 광속" defaultOpen={false}
          help={<HelpTooltip label="방향별 유출 광속 도움말">모델 외곽 경계 상자를 최종 통과한 Ray의 광속(lm)을 유출 방향별로 합산합니다.</HelpTooltip>}>
        <div className="text-sm font-semibold">{previewDirectionOptions.find((item) => item.id === angularSummary.direction)?.label}</div>
        <div className="text-xs text-muted-foreground">선택 방향 {angularSummary.selected_count.toLocaleString()} rays · 제외 {angularSummary.excluded_count.toLocaleString()} rays</div>
        {angularSummary.cells.some((cell) => !cell.angle_bin_counts) && !previewPoints.some(point => point.observerAngles) ? <div role="status" className="text-xs text-amber-700">각도별 위치 정보 없음 · Preview 재실행 필요</div> : null}
        <table className="w-full text-right text-xs"><thead><tr><th className="text-left">각도</th><th>Rays</th><th>Flux (lm)</th></tr></thead>
          <tbody>{angularSummary.bins.map((bin, index) => <tr key={bin.min_deg} onClick={event => { if (!(event.target as HTMLElement).closest('button')) setHighlight({kind:'escape',bin:index}) }} className={cn(highlight?.kind === 'escape' && highlight.bin === index && 'bg-orange-500/20')}><td className="py-1 text-left"><button type="button" className="w-full text-left" aria-pressed={highlight?.kind === 'escape' && highlight.bin === index} disabled={!previewPoints.some(point => point.angleBins || point.observerAngles)} onClick={() => setHighlight({ kind: 'escape', bin: index })}>{bin.min_deg}–{bin.max_deg}°</button></td><td>{bin.count.toLocaleString()}</td><td>{bin.flux_lumen.toExponential(3)}</td></tr>)}</tbody>
        </table>
        </CollapsibleSection> : null}
        {candidates.length > 0 ? (
          <CollapsibleSection title="위치별 검출점" count={candidates.length} defaultOpen={false}
            open={!candidatesCollapsed} onOpenChange={open => setCandidatesCollapsed(!open)}
            help={
            <HelpTooltip label="후보 도움말">목록이나 Point 제목에 포커스한 상태에서 ↑/↓로 이전·다음 Point를 선택합니다. Home/End는 처음·마지막으로 이동하며 페이지 전환과 스크롤은 자동입니다. 상세 정보와 입력칸에서는 방향키를 가로채지 않습니다. Viewer의 Leak 점을 클릭하면 해당 후보를 강조하고 목록을 펼쳐 이동합니다. 선택한 Point의 Ray 화살선으로 방향을 확인합니다. CAD Hide·투명도·단면 표시는 Leak 점의 차폐를 해제하지 않습니다. 활성 CAD와 Block으로 실제 가려지는 점은 표시·클릭에서 제외하며, 해석 제외·삭제 부품은 차폐에서 제외합니다. 셀 평균보다 저장된 실제 경로의 표본 위치를 우선합니다. 선택 시 주황 화살표는 검출된 대표 Ray의 광원→관찰자 경로, 하늘색 화살표는 저장된 경로의 관찰 끝점에서 바깥으로 표시하는 방향 안내이며 광량이나 추가 교차 검사를 뜻하지 않습니다. 인접 위치와 유사한 광원·반사점 경로의 후보를 묶으며 대표 각도로 Receiver를 생성합니다. 경로 탐색의 대표 각도는 가장 밝은 각도가 아닙니다. 휘도 모드는 직광이 확인된 셀의 직광 경로를 우선 보존하며 총 휘도는 모든 유효 기여를 합산합니다. 후보의 추정 최고 휘도는 연속 각도의 최대값이나 가시 범위 경계는 아닙니다. 묶음의 검출 각도 목록에서 각 방향을 확인하세요. 경로 검출은 방향 조건을 만족하는 경로의 존재이며 lm·nit나 육안 가시성 판정이 아닙니다. BSDF의 미약한 산란 성분도 검출될 수 있습니다. 상대 Priority는 광원 추적 후보 간 상대값이며 절대 위험도나 측정값이 아닙니다. 저장된 경로가 없으면 두 종류의 화살표를 표시하지 않습니다. 목록에서 후보를 선택하면 해당 점을 강조합니다. 역추적 후보의 정밀해석 준비는 검출 당시의 기준 축과 각도를 Receiver에 적용합니다. 처음에는 단일 각도이며 범위와 간격은 Receiver 편집에서 변경합니다. 삭제하면 현재 결과 목록과 해당 강조점에서 제거합니다. 해석 원본과 각도별 집계, 이미 생성한 ROI·Receiver는 유지합니다. Preview를 다시 실행하면 새 결과에서 다시 검출될 수 있습니다.</HelpTooltip>
            }>
          <div className="flex min-w-0 items-center gap-1 text-xs">
            <select aria-label="Point 목록 보기" className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-1" value={listGrouping} onChange={event => { setListGrouping(event.currentTarget.value as PointListGrouping); setGroupFilter('all'); setCandidatePage(0); setExpandedGroups(new Set()); setGroupPages({}) }}><option value="none">개별 Point</option><option value="route">유사 경로 그룹</option></select>
            {listGrouping !== 'none' ? <select aria-label="Point 그룹 필터" className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-1" value={groupFilter} onChange={event => { setGroupFilter(event.currentTarget.value); setCandidatePage(0) }}><option value="all">전체 그룹</option>{listGroups.map(group => <option key={group.id} value={group.id}>{group.label} · {group.members.length}</option>)}</select> : null}
            <HelpTooltip label="Point 그룹 도움말">경로 뒤 숫자는 그룹 번호가 아니라 검출 표본 수입니다. 검출 횟수가 같다는 이유로 묶지 않습니다. 유사 경로 그룹은 광원·중간 반사 위치와 경로 형태를 거리 기준으로 비교하며 시야각은 별도로 유지합니다. 경로가 없는 Point는 유사 경로 그룹에서 개별로 유지합니다. 그룹 제목을 누르면 모든 구성 Point를 함께 강조합니다. +로 펼쳐 개별 Point를 선택할 수 있습니다. Receiver 생성·검증·정밀해석은 개별 Point를 선택해 실행합니다. 그룹 보기는 원본 결과를 합치거나 삭제하지 않습니다.</HelpTooltip>
          </div>
          <div className="flex flex-wrap items-center gap-1 text-xs"><span>묶음 거리 (mm)</span><NumberInput aria-label="Leak 묶음 거리 (mm)" className="h-7 w-16 rounded border border-border px-1" value={groupDistance} min={1} max={100} onValueChange={value => {
            setGroupDistance(Math.max(1, Math.min(100, value)))
            leakPreviewStore.setState({ groupDragSelection: null })
          }} />
            <Button size="sm" variant="outline" aria-pressed={groupDragSelection !== null}
              disabled={candidates.length < 2 || isRunning || validatingCandidateId !== null}
              onClick={() => {
                if (groupDragSelection !== 'armed') leakPreviewStore.getState().setVisualizationVisible(true)
                leakPreviewStore.setState({ groupDragSelection: groupDragSelection === 'armed' ? null : 'armed' })
              }}>{groupDragSelection === 'armed' ? '드래그 취소' : '드래그 선택'}</Button>
            {groupDragSelection !== null && groupDragSelection !== 'armed' && <span role="status">{groupDragSelection.length}개 후보 선택</span>}
            {Array.isArray(groupDragSelection) && <Button size="sm" variant="ghost"
              onClick={() => leakPreviewStore.setState({ groupDragSelection: null })}>선택 해제</Button>}
            <HelpTooltip label="Leak 묶음 도움말">묶음 거리는 가까운 유사 경로를 찾는 데 사용합니다. 드래그 선택은 3D 뷰에서 박스에 들어온 검출점의 후보들을 하나로 묶습니다. 경로 묶기 버튼을 누르면 선택한 방식으로 반영됩니다.</HelpTooltip>
            <Button size="sm" variant="outline" disabled={candidates.length < 2 || isRunning || validatingCandidateId !== null ||
              groupDragSelection === 'armed' || (groupDragSelection !== null && groupDragSelection.length < 2)} onClick={() => {
              const state = leakPreviewStore.getState()
              if (!state.result) return
              const selectedIds = Array.isArray(state.groupDragSelection)
                ? new Set(state.groupDragSelection.filter(id => state.candidates.some(candidate => candidate.id === id))) : undefined
              if (state.groupDragSelection === 'armed' || (selectedIds && selectedIds.size < 2)) return
              const grouped = groupObserverCandidates(state.points, state.candidates, groupDistance, selectedIds)
              setGroupUndo(state)
              setDetection(state.result, grouped.points, grouped.candidates)
              const selected = grouped.candidates.find(candidate => selectedIds
                ? selectedIds.has(candidate.id)
                : candidate.id === state.selectedCandidateId || candidate.sourceCandidateIds?.includes(state.selectedCandidateId ?? ''))
              if (selected) selectCandidate(selected.id, 'viewer')
              setCandidatePage(0)
              setMessage(`경로 묶기 · ${state.candidates.length} → ${grouped.candidates.length}개`)
            }}>{groupDragSelection === null ? '유사 경로 묶기' : '선택 경로 묶기'}</Button>
            <Button size="sm" variant="ghost" disabled={!groupUndo || isRunning || validatingCandidateId !== null} onClick={() => {
              if (groupUndo?.result && groupUndo.sceneToken === leakPreviewStore.getState().sceneToken) {
                setDetection(groupUndo.result, groupUndo.points, groupUndo.candidates)
                selectCandidate(groupUndo.selectedCandidateId, 'viewer')
                setMessage(`경로 묶음 되돌림 · ${groupUndo.candidates.length}개`)
              }
              setGroupUndo(null)
            }}>묶음 되돌리기</Button>
          </div>
          <div role="group" aria-label="위치별 검출점" tabIndex={0}
            onKeyDown={event => {
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
              const target = event.target as HTMLElement
              if (target.closest('input, textarea, select, [contenteditable="true"], details') ||
                (target.closest('button') && !target.closest('[data-leak-point-select]'))) return
              if (!candidates.length) return
              event.preventDefault()
              event.stopPropagation()
              const focusedId = target.closest<HTMLElement>('[data-point-id]')?.dataset.pointId
              const current = candidates.findIndex(point => point.id === (focusedId ?? selectedCandidateId))
              const index = event.key === 'Home' ? 0 : event.key === 'End' ? candidates.length - 1
                : current < 0 ? event.key === 'ArrowUp' ? candidates.length - 1 : 0
                : Math.max(0, Math.min(candidates.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)))
              const next = candidates[index]
              keyboardPointFocus.current = next.id
              if (listGrouping === 'none') setCandidatePage(Math.floor(index / 100))
              else {
                const groupIndex = listGroups.findIndex(group => group.members.some(point => point.id === next.id))
                if (groupIndex >= 0) {
                  setGroupFilter('all')
                  setExpandedGroups(previous => new Set([...previous, listGroups[groupIndex].id]))
                  setGroupPages(previous => ({ ...previous, [listGroups[groupIndex].id]: Math.floor(listGroups[groupIndex].members.findIndex(point => point.id === next.id) / 100) }))
                  setCandidatePage(Math.floor(groupIndex / 100))
                }
              }
              selectCandidate(next.id)
              // At the first/last boundary selection may not change.
              if (next.id === selectedCandidateId) {
                const row = candidateRows.current.get(next.id)
                if (row) {
                  row.querySelector<HTMLButtonElement>('[data-leak-point-select]')?.focus({ preventScroll: true })
                  row.scrollIntoView?.({ block: 'nearest' })
                  keyboardPointFocus.current = null
                }
              }
            }}
            className="max-h-[32rem] space-y-2 overflow-y-auto pr-1 focus-visible:outline-2 focus-visible:outline-primary">{listGrouping === 'none' ? candidates.slice(safeCandidatePage * 100, (safeCandidatePage + 1) * 100).map(renderCandidateRow)
            : filteredGroups.slice(safeCandidatePage * 100, (safeCandidatePage + 1) * 100).map(group => {
              const expanded = expandedGroups.has(group.id)
              const childPage = Math.min(groupPages[group.id] ?? 0, Math.max(0, Math.ceil(group.members.length / 100)-1))
              const allSelected = group.members.every(point => selectedGroupSet.has(point.id))
              return <section key={group.id} className="rounded-lg border border-border p-1.5">
                <div className="flex min-w-0 items-center gap-1">
                  <Button size="icon-xs" variant="ghost" aria-label={`${group.label} ${expanded ? '접기' : '펼치기'}`} aria-expanded={expanded} onClick={() => setExpandedGroups(previous => { const next = new Set(previous); if (expanded) next.delete(group.id); else next.add(group.id); return next })}>{expanded ? <Minus/> : <Plus/>}</Button>
                  <button type="button" aria-pressed={allSelected} title={`${group.label} · ${group.members.length} Points`} className="min-w-0 flex-1 truncate whitespace-nowrap text-left text-xs font-semibold" onClick={() => selectCandidateGroup(group.members.map(point => point.id))}>{group.label} · {group.members.length} Points</button>
                </div>
                {expanded ? <div className="mt-1 space-y-1 border-l border-border pl-2">{group.members.slice(childPage*100, (childPage+1)*100).map(renderCandidateRow)}
                  {group.members.length > 100 ? <div className="flex items-center justify-between gap-1 text-xs"><Button size="sm" variant="outline" aria-label={`${group.label} 이전 Point`} disabled={childPage === 0} onClick={() => setGroupPages(previous => ({...previous,[group.id]:childPage-1}))}>이전</Button><span>{childPage*100+1}–{Math.min(group.members.length,(childPage+1)*100)} / {group.members.length}</span><Button size="sm" variant="outline" aria-label={`${group.label} 다음 Point`} disabled={(childPage+1)*100 >= group.members.length} onClick={() => setGroupPages(previous => ({...previous,[group.id]:childPage+1}))}>다음</Button></div> : null}
                </div> : null}
              </section>
            })}{candidatePageCount > 1 ? <div className="flex items-center justify-between gap-2"><Button size="sm" variant="outline" aria-label="이전 후보" disabled={safeCandidatePage === 0} onClick={() => setCandidatePage(safeCandidatePage - 1)}>이전</Button><span className="text-xs">{safeCandidatePage * 100 + 1}–{Math.min(itemCount, (safeCandidatePage + 1) * 100)} / {itemCount}{listGrouping === 'none' ? '' : ' 그룹'}</span><Button size="sm" variant="outline" aria-label="다음 후보" disabled={safeCandidatePage === candidatePageCount - 1} onClick={() => setCandidatePage(safeCandidatePage + 1)}>다음</Button></div> : null}</div>
          </CollapsibleSection>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={!previewResult} onClick={exportPreviewReport}>Excel 내보내기</Button>
          <Button size="sm" variant="outline" disabled={!previewResult || !onSaveProject} onClick={onSaveProject}>.bitsam 저장</Button>
        </div>
        {typeof previewElapsed === 'number' && Number.isFinite(previewElapsed) ? <CollapsibleSection title="실행 상세" defaultOpen={false}>
        {typeof previewElapsed === 'number' && Number.isFinite(previewElapsed) ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs tabular-nums">
            <span className="font-medium">
              {activeJob?.result_reused_from_job_id ? '결과 불러오기' : isRunning ? 'Preview 경과' : 'Preview 소요'} {previewElapsed.toLocaleString('ko-KR', { maximumFractionDigits: 2 })}초
            </span>
            {activeJob?.status === 'completed' && !activeJob.result_reused_from_job_id && !activeJob.resumed_from_job_id
              ? previewTimings.map(({ label, seconds }) => typeof seconds === 'number' && Number.isFinite(seconds)
                ? <span key={label}>{label} {seconds.toLocaleString('ko-KR', { maximumFractionDigits: 2 })}초</span>
                : null)
              : null}
            <HelpTooltip label="Preview 소요 시간 도움말">서버가 이번 Preview 요청을 접수한 뒤의 시간입니다. 대기·준비·광선 추적·결과 정리를 포함합니다. 이어 실행은 이번 요청의 시간이며, 완료 결과를 재사용하면 결과를 불러온 시간이 표시됩니다.</HelpTooltip>
          </div>
        ) : null}
        </CollapsibleSection> : null}
      </CollapsibleSection>
      <CollapsibleSection title="대표 Ray 선택" defaultOpen={false}>
        <div role="toolbar" aria-label="선택 Leak 작업" className="space-y-2 rounded-lg border border-orange-300 bg-background p-2">
          <div className="flex items-center gap-1 text-xs font-semibold">{selectedCandidate ? pointRowLabel(selectedCandidate, (candidateIndices.get(selectedCandidate.id) ?? 0)) : selectedGroupIds.length ? `그룹 선택 · ${selectedGroupIds.length} Points` : 'Leak 선택 없음'}<HelpTooltip label="선택 Leak 작업 도움말">뷰어의 점 또는 후보 행을 선택한 뒤 공통 작업 버튼을 누르세요. 검증된 관찰 면을 Leak 점으로 표시하고, 외부 빛기둥은 표시하지 않고 선택한 Point의 실제 Ray 화살선으로 방향을 확인합니다. 부드러운 번짐은 검출 위치 안내이며 실제 휘도 영상이 아닙니다. Leak 점과 Ray는 위치·경로 안내이며 육안 렌더링이나 실측 밝기가 아닙니다. 선택한 Point에서 정밀해석을 준비할 수 있습니다. 묶음은 대표 경로·대표 시야각 한 곳을 검사하며 모든 구성원의 검증 통과를 뜻하지 않습니다. 경로 검증 중 회전 표시는 요청 대기 상태이며 서버 세부 진행률은 아닙니다.</HelpTooltip><HelpTooltip label="Preview 결과 저장 도움말">프로젝트 저장 시 Preview 결과·검출점·후보 목록·각도별 집계와 선택·표시 상태를 함께 저장합니다. 삭제한 후보도 그대로 유지합니다. 다시 열거나 Case를 전환하면 결과를 복원하며 실행 중 작업은 재개하지 않습니다. 광원·재질·형상 등 검사 조건이 달라지면 재실행이 필요합니다.</HelpTooltip></div>
          {selectedCandidate?.observerEvidence ? <div className="flex items-center gap-1">
            <Button size="sm" variant="outline" disabled={observerSummary?.measure !== 'luminance_cd_m2'} onClick={() => { const observation = highestObservedLuminance(selectedCandidate.id, previewPoints, observerSummary, displayedObservationIndex); if (observation) selectCandidate(selectedCandidate.id, 'list', observation); else setMessage('유효한 관찰 휘도 표본 없음 · Preview 재실행 필요') }}>최고 휘도 표본</Button>
            <Button size="sm" variant="ghost" disabled={!selectedObservation} onClick={() => selectCandidate(selectedCandidate.id)}>대표 경로</Button>
            <HelpTooltip label="관찰 표본 선택 도움말">뷰어 점을 클릭하면 그 점의 검출 당시 각도와 실제 저장 경로로 Ray·Receiver를 연결합니다. 최고 휘도 표본은 현재 후보에 보존된 유효 셀 중 평균 추정 휘도가 가장 높은 표본이며, 검사하지 않은 각도까지 포함한 최대값은 아닙니다. 셀의 평균 휘도와 대표 경로 한 개의 기여도는 다르며, 개별 표본 선택은 현재 화면에서만 유지합니다. 대표 경로는 표시 각도에서 기본 표본으로 돌아갑니다. 전체에서는 묶음의 기본 경로를 사용합니다. 화면 카메라는 자동 회전하지 않습니다.</HelpTooltip>
          </div> : null}
            {selectedCandidate?.observerEvidence ? <div className="max-h-36 overflow-auto">
              {representativeObservations(selectedCandidate.id, displayedObservationIndex).map(({ selection, cell }, index) =>
                <Button key={JSON.stringify(selection)} size="sm" variant="ghost"
                  onClick={() => selectCandidate(selectedCandidate.id, 'list', selection)}>
                  Ray {index + 1} · {selection.angles.join('° / ')}° · {cell.representative_path?.length === 2 ? '직광' : '반사'}
                </Button>)}
            </div> : null}
          {precisionPreparationBlock ? <div role="status" className="text-xs">{precisionPreparationBlock}</div> : null}
          {selectedObservation && selectedCandidate ? <div role="status" className="text-xs">개별 관찰 표본 · {selectedCandidate?.representativePath?.length === 2 ? '직광' : '반사 경로'}</div> : null}
          {precisionDraft && precisionDraft.caseId === activeCadCaseId && precisionDraft.candidate.id === selectedCandidate?.id &&
            precisionPreparationBlock === null ? <PrecisionPreparation receiver={precisionDraft.receiver}
              path={precisionDraft.candidate.representativePath} scene={scene} emitters={precisionSources()}
              transform={createLeakPreviewPointTransform(scene, transformRules)}
              clipBox={candidatePrecisionRoi(scene, precisionDraft.candidate, transformRules)}
              excluded={new Set([...excludedComponentIds, ...deletedComponentIds])} epsilon={rayTraceConfig.epsilon_mm}
              onCancel={() => setPrecisionDraft(null)}
              onApply={(receiver, aim) => createRoi(precisionDraft.candidate, receiver, aim)} /> : null}
          <div className="grid grid-cols-2 gap-1.5">
            <div className="flex items-center gap-1"><Button className="flex-1" size="sm" disabled={precisionPreparationBlock !== null}
              onClick={() => {
                if (!selectedCandidate) return
                const index = (candidateIndices.get(selectedCandidate.id) ?? 0) + 1
                setPrecisionDraft({ caseId: activeCadCaseId, candidate: selectedCandidate, receiver: buildPrecisionReceiver(selectedCandidate, index) })
              }}>정밀해석 준비</Button><HelpTooltip label="정밀해석 준비 도움말">ROI는 검출 영역에 좌우·상하 30 mm 여유를 두고 저장된 경로를 포함합니다. CAD 전체를 추적하고 ROI로 발광면을 절단합니다. 총광속은 남은 발광면적에 비례해 계산합니다. 자동 Receiver는 관찰 셀을 감싸고 사방에 5 mm 여유를 둡니다. Target Aim을 사용하면 기존 광원을 복제하고 선택한 Surface로 발사합니다.</HelpTooltip></div>
            <Button size="sm" variant="outline" disabled={!selectedCandidate?.observerEvidence || comparisonCaseCount < 2 || isRunning || !samePreviewSignature(runSignature, previewInputSignature)} onClick={() => setCaseComparison(true)}>Case 비교</Button>
            {selectedCandidate?.observerEvidence && selectedCandidate.representativePath && <div className="col-span-2 flex items-center gap-2 text-xs">
              <label className="flex items-center gap-1"><input type="checkbox" checked={pathGuidance} disabled={previewInputsChanged || isRunning} onChange={event => setPathGuidance(event.currentTarget.checked)} />경로 유도</label>
              <HelpTooltip label="경로 유도 도움말">선택한 경로의 첫 반사점 주변을 일부 발사에 사용하고 추출 확률로 광량을 보정합니다. 직광 경로는 Receiver 면적을 사용합니다. 나머지 광선은 기본 배광으로 발사합니다. 한쪽 면 Lambertian·Isotropic 배치 광원을 지원합니다. Minimum energy는 0으로 설정하거나 Russian Roulette 종료 방식을 사용하세요.</HelpTooltip>
              <NumberInput aria-label="경로 유도 비중 (%)" className="h-7 w-16 rounded border px-1" min={1} max={95} step={1} value={pathGuidancePercent} disabled={previewInputsChanged || !pathGuidance || isRunning} onValueChange={value => setPathGuidancePercent(Math.min(95, Math.max(1, value)))} />%
            </div>}
          </div>
        </div>
      </CollapsibleSection>
    </div>
  )
}

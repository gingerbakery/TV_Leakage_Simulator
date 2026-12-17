import { useReceiverViewSweepManager } from '@/features/raytracing/receiver-view-sweep-manager'
import { cadExportFilename } from '@/lib/cad-export-filename'
import { ReceiverViewSweepDialog } from '@/features/raytracing/receiver-view-sweep-dialog'
import { formatReceiverViewSweepProgress } from '@/features/raytracing/receiver-view-sweep'
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  apiClient,
  apiQueryKeys,
  useRayTraceJobQuery,
  useSceneQuery,
  type RayTraceResult,
} from '@/api'
import { useQueryClient } from '@tanstack/react-query'
import {
  isPortableProject,
  loadPortableBundle,
  savePortableProject,
  savePortableWorkspace,
  chooseWorkspaceSaveTarget,
  type PortableWorkspaceRestore,
  type PortableWorkspaceSaveCase,
} from '@/features/projects/portable-project'
import { ProjectFileDialog, type ProjectFileNotice } from '@/features/projects/project-file-dialog'
import {
  Box,
  BookOpen,
  CircleDot,
  Copy,
  FolderOpen,
  Moon,
  Save,
  LoaderCircle,
  Sun,
} from 'lucide-react'

import { AppDialog, ConfirmationDialog } from '@/components/common'
import { ViewerWorkspace } from '@/components/layout/viewer-workspace'
import {
  WorkflowSidebar,
  type WorkflowSectionId,
} from '@/components/layout/workflow-sidebar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import type { ComponentEditorRequest } from '@/features/components'
import { getComponentDisplayName } from '@/features/components'
import { MaterialEditorDialog } from '@/features/materials'
import { LtValidationDialog } from '@/features/lt-validation'
import { SurfacePropertyDialog } from '@/features/materials/surface-property-dialog'
import {
  bitsamDownloadFileName,
  compareBitsamProjectScene,
  createBitsamSettingsOnlyState,
  createBitsamProject,
  createBitsamProjectFromLoadedProject,
  saveBitsamProject,
  readBitsamProjectFile,
  type BitsamProject,
} from '@/features/projects'
import {
  matchSetupComponents,
  sceneComponentMatchMetadata,
} from '@/features/projects/copy-analysis-setup'
import {
  BatchRayTracingDialog,
  useBatchRayTracingManager,
  type RayObjectEditRequest,
  type ViewerCameraFrame,
} from '@/features/raytracing'
import { TransformEditorDialog } from '@/features/transforms'
import { receiverMeetsStatisticalTarget } from '@/features/raytracing/ray-tracing-model'
import { createLeakPreviewPointTransform } from '@/features/leak-preview/leak-preview-geometry'
import { previewSignature } from '@/features/leak-preview/leak-preview-signature'
import {
  leakPreviewStore,
  snapshotLeakPreviewProjectState,
  snapshotLeakPreviewResult,
} from '@/features/leak-preview'
import {
  groupRoiFacesByComponent,
  resolveFacesInRoiBox,
  resolveNearestVisibleFace,
} from '@/features/roi'
import {
  assertCompatibleProjectLibrary,
  mergeRayTraceReceiverResults,
  createWorkspaceStore,
  useWorkspaceStore,
  workspaceSelectors,
  workspaceStore,
  type CadCase,
  type CopySetupTarget,
  type CopySetupSection,
  type LinkedSetupSection,
  type WorkspaceSnapshot,
} from '@/stores'

type ComponentDialogType = 'material' | 'transform' | 'delete'

const copySetupLabels: Record<CopySetupSection, string> = {
  receivers: 'Receiver', emitters: 'Emitter', runOptions: 'Run option',
  allowedAreas: 'Allowed', blockers: 'Block', accessoryCads: 'ACC CAD',
}
const allCopySetupSections = Object.keys(copySetupLabels) as CopySetupSection[]

const WORKFLOW_SIDEBAR_STORAGE_KEY = 'tv-leakage-workflow-sidebar-width'
const WORKFLOW_SIDEBAR_MIN_WIDTH = 320
const WORKFLOW_SIDEBAR_DEFAULT_WIDTH = 384
const WORKFLOW_SIDEBAR_WIDE_WIDTH = 464
const WORKFLOW_SIDEBAR_MAX_WIDTH = 560

const omittedTraceWarning = {
  message: '정밀 해석 형상이 빠진 상태로 저장했습니다.',
  detail: '원본 CAD, 표시 형상, 해석 설정 및 기존 결과는 보존됩니다. 다시 해석하려면 CAD를 다시 가져온 뒤 면 할당을 확인하세요.',
}

function traceBindingWarning(error: string, caseName?: string) {
  const message = error.startsWith('CAD 재읽기 중 메시가')
    ? error
    : '정밀 해석 형상을 준비하지 못했습니다. CAD를 다시 가져온 뒤 면 할당을 확인하세요.'
  return {
    message: caseName ? `${caseName} · ${message}` : message,
    detail: message === error
      ? '저장된 표시 형상과 재생성된 메시의 면 연결을 안전하게 확인하지 못했습니다. 기존 결과를 열거나 프로젝트를 다시 저장할 수 있습니다. 비교 값은 서버 로그의 cad.portable_binding_check에서 확인할 수 있습니다.'
      : error,
  }
}

function workflowSidebarMaxWidth(viewportWidth = window.innerWidth) {
  if (viewportWidth < 1024) return WORKFLOW_SIDEBAR_MAX_WIDTH
  return Math.max(
    WORKFLOW_SIDEBAR_MIN_WIDTH,
    Math.min(
      WORKFLOW_SIDEBAR_MAX_WIDTH,
      Math.floor(viewportWidth * 0.46),
    ),
  )
}

function clampWorkflowSidebarWidth(
  width: number,
  viewportWidth = window.innerWidth,
) {
  return Math.round(
    Math.min(
      Math.max(width, WORKFLOW_SIDEBAR_MIN_WIDTH),
      workflowSidebarMaxWidth(viewportWidth),
    ),
  )
}

function workspaceSnapshotForCase(
  state: WorkspaceSnapshot,
  cadCase: CadCase,
): WorkspaceSnapshot {
  if (cadCase.caseId === state.activeCadCaseId) return state
  return {
    ...state,
    ...(cadCase.workspaceState ?? {}),
    activeCad: cadCase.cad,
    activeCadCaseId: cadCase.caseId,
  }
}

function workspaceProjectName(cases: CadCase[]): string {
  const first = cases[0]
  const source = first?.name || first?.cad.displayName || 'leakage-workspace'
  const extension = source.lastIndexOf('.')
  const base = (extension > 0 ? source.slice(0, extension) : source).trim()
  return cases.length > 1 ? `${base || 'leakage'}-workspace` : base
}

export function SimulatorShell() {
  const queryClient = useQueryClient()
  const batchRayTracing = useBatchRayTracingManager()
  const receiverViewSweep = useReceiverViewSweepManager()
  const [projectProgress, setProjectProgress] = useState('')
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    window.localStorage.getItem('tv-leakage-theme') === 'dark'
      ? 'dark'
      : 'light',
  )
  const [activeSection, setActiveSection] =
    useState<WorkflowSectionId>('model-import')
  const [workflowSidebarWidth, setWorkflowSidebarWidth] = useState(() => {
    const storedWidth = Number(
      window.localStorage.getItem(WORKFLOW_SIDEBAR_STORAGE_KEY),
    )
    return Number.isFinite(storedWidth) && storedWidth > 0
      ? clampWorkflowSidebarWidth(storedWidth)
      : clampWorkflowSidebarWidth(WORKFLOW_SIDEBAR_DEFAULT_WIDTH)
  })
  const [isWorkflowSidebarResizing, setIsWorkflowSidebarResizing] =
    useState(false)
  const workflowSidebarResizeStartRef = useRef<{
    pointerId: number
    clientX: number
    width: number
  } | null>(null)
  const [viewerCameraFrame, setViewerCameraFrame] =
    useState<ViewerCameraFrame | null>(null)
  const [rayTraceResultOpen, setRayTraceResultOpen] = useState(false)
  const [ltValidationOpen, setLtValidationOpen] = useState(false)
  const [autoConvergenceCancelToken, setAutoConvergenceCancelToken] =
    useState(0)
  const [displayedRayTraceResult, setDisplayedRayTraceResult] =
    useState<RayTraceResult | null>(null)
  const [rayObjectEditRequest, setRayObjectEditRequest] =
    useState<RayObjectEditRequest | null>(null)
  const [componentDialog, setComponentDialog] = useState<{
    type: ComponentDialogType
    componentId: number
    surfaceOnly?: boolean
    surfaceTarget?: 'faces' | 'part'
  } | null>(null)
  const [noticeDialog, setNoticeDialog] = useState<{
    title: string
    description: string
    action?: 'select-gpu'
  } | null>(null)
  const [projectFileNotice, setProjectFileNotice] = useState<ProjectFileNotice | null>(null)
  const [copySetupOpen, setCopySetupOpen] = useState(false)
  const [copySetupAll, setCopySetupAll] = useState(true)
  const [copySetupSections, setCopySetupSections] = useState<CopySetupSection[]>(allCopySetupSections)
  const [copySetupTargetIds, setCopySetupTargetIds] = useState<string[]>([])
  const [copySetupPending, setCopySetupPending] = useState(false)
  const [copySetupProgress, setCopySetupProgress] = useState('')
  const [pendingProject, setPendingProject] =
    useState<BitsamProject | null>(null)
  const [pendingWorkspaceRestore, setPendingWorkspaceRestore] =
    useState<File | null>(null)
  const [loadedProjectSource, setLoadedProjectSource] =
    useState<BitsamProject | null>(null)
  const [loadedWorkspaceName, setLoadedWorkspaceName] =
    useState<string | null>(null)
  const noticeReturnFocusRef = useRef<HTMLElement>(null)
  const projectFileReturnFocusRef = useRef<HTMLElement>(null)
  const componentReturnFocusRef = useRef<HTMLElement>(null)
  const projectFileInputRef = useRef<HTMLInputElement>(null)
  const projectLoadAttemptRef = useRef('')
  const copySetupAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    document.documentElement.style.colorScheme = theme
    window.localStorage.setItem('tv-leakage-theme', theme)
  }, [theme])

  useEffect(() => {
    window.localStorage.setItem(
      WORKFLOW_SIDEBAR_STORAGE_KEY,
      String(workflowSidebarWidth),
    )
  }, [workflowSidebarWidth])

  useEffect(() => {
    const clampToViewport = () =>
      setWorkflowSidebarWidth((current) =>
        clampWorkflowSidebarWidth(current),
      )

    window.addEventListener('resize', clampToViewport)
    return () => window.removeEventListener('resize', clampToViewport)
  }, [])
  const lastOpenedResultRunIdRef = useRef('')
  const previousActiveCaseIdRef = useRef<string | null>(null)
  const suppressedCaseJobIdRef = useRef<string | null>(null)
  const suppressedCaseRunIdRef = useRef<string | null>(null)
  const activeCad = useWorkspaceStore(workspaceSelectors.activeCad)
  const cadCases = useWorkspaceStore(workspaceSelectors.cadCases)
  const activeCadCaseId = useWorkspaceStore(workspaceSelectors.activeCadCaseId)
  const activeAccessoryPaths = cadCases.find((item) => item.caseId === activeCadCaseId)
    ?.accessoryCads?.filter((item) => item.visible).map((item) => item.cad.path) ?? []
  const activeCadCaseVisible =
    cadCases.find((item) => item.caseId === activeCadCaseId)?.visible ?? true
  const requiresWorkspacePackage =
    cadCases.length > 1 ||
    cadCases.some((item) => (item.accessoryCads ?? []).length > 0)
  const nameOverrides = useWorkspaceStore(
    workspaceSelectors.componentNameOverrides,
  )
  const actions = useWorkspaceStore(workspaceSelectors.actions)
  const activeRayTraceJobId = useWorkspaceStore(
    workspaceSelectors.activeRayTraceJobId,
  )
  const emitters = useWorkspaceStore(workspaceSelectors.emitters)
  const receivers = useWorkspaceStore(workspaceSelectors.receivers)
  const roiScopes = useWorkspaceStore(workspaceSelectors.roiScopes)
  const transformRules = useWorkspaceStore(workspaceSelectors.transformRules)
  const rayTraceConfig = useWorkspaceStore(workspaceSelectors.rayTraceConfig)
  const restoredRayTraceResult = useWorkspaceStore(
    workspaceSelectors.restoredRayTraceResult,
  )
  const singleRayTraceRun = useWorkspaceStore(
    workspaceSelectors.singleRayTraceRun,
  )
  const sceneQuery = useSceneQuery(activeCad?.path ?? '', activeAccessoryPaths)
  const rayTraceJobQuery = useRayTraceJobQuery(activeRayTraceJobId)
  const rayTraceJob = rayTraceJobQuery.data
  const trackedSingleRayTraceJobQuery = useRayTraceJobQuery(
    singleRayTraceRun?.jobId ?? null,
  )
  const trackedSingleRayTraceJob = trackedSingleRayTraceJobQuery.data
  const singleRayTraceRunning = singleRayTraceRun !== null
  const rawRayTraceResult =
    rayTraceJob?.status === 'completed'
      ? rayTraceJob.result
      : restoredRayTraceResult
  const savedActiveCaseResult = cadCases.find(
    (item) => item.caseId === activeCadCaseId,
  )?.latestResult
  const rayTraceResult = useMemo(() => {
    if (!rawRayTraceResult) return rawRayTraceResult
    if (savedActiveCaseResult?.run_id === rawRayTraceResult.run_id) {
      return savedActiveCaseResult
    }
    return mergeRayTraceReceiverResults(
      savedActiveCaseResult,
      rawRayTraceResult,
      receivers,
    )
  }, [rawRayTraceResult, receivers, savedActiveCaseResult])
  const scene = sceneQuery.data
  const sceneErrorMessage = sceneQuery.error?.message
  const canReuseLoadedProjectReference =
    loadedProjectSource !== null &&
    (!activeCad ||
      activeCad.displayName.toLocaleLowerCase() ===
        loadedProjectSource.cad.display_name.toLocaleLowerCase())

  useEffect(() => {
    if (
      !singleRayTraceRun?.jobId ||
      trackedSingleRayTraceJob?.job_id !== singleRayTraceRun.jobId ||
      !['completed', 'failed', 'cancelled'].includes(
        trackedSingleRayTraceJob.status,
      )
    ) return
    // Auto convergence owns the lock across all of its attached segments. The
    // Ray Tracing panel clears that lock after deciding whether another
    // segment is needed. A detached terminal job (for example, a retry whose
    // result window was closed while start was in flight) no longer belongs to
    // that chain and can release here after this tracker confirms termination.
    if (
      trackedSingleRayTraceJob.status === 'completed' &&
      rayTraceConfig.auto_convergence &&
      activeRayTraceJobId === singleRayTraceRun.jobId
    ) return
    actions.clearSingleRayTraceRun(singleRayTraceRun.jobId)
  }, [
    actions,
    activeRayTraceJobId,
    rayTraceConfig.auto_convergence,
    singleRayTraceRun,
    trackedSingleRayTraceJob,
  ])

  useEffect(() => {
    if (!singleRayTraceRun?.jobId || !trackedSingleRayTraceJobQuery.isError) {
      return
    }
    if (
      workspaceStore.getState().singleRayTraceRun?.jobId !==
      singleRayTraceRun.jobId
    ) return
    workspaceStore.getState().actions
      .clearSingleRayTraceRun(singleRayTraceRun.jobId)
    setNoticeDialog({
      title: 'Ray Tracing 연결이 종료되었습니다',
      description:
        '서버에서 실행 상태를 더 이상 확인할 수 없어 실행 잠금을 해제했습니다. 결과를 확인한 뒤 필요하면 다시 실행해 주세요.',
    })
  }, [singleRayTraceRun, trackedSingleRayTraceJobQuery.isError])

  useEffect(() => {
    if (!scene || !activeCadCaseId) return
    actions.setCadCaseComponentMatchMetadata(
      activeCadCaseId,
      sceneComponentMatchMetadata(scene),
    )
  }, [actions, activeCadCaseId, scene])

  const activeComponent =
    scene?.components.find(
      (component) =>
        component.component_id === componentDialog?.componentId,
    ) ?? null
  const activeComponentName = activeComponent
    ? getComponentDisplayName(activeComponent, nameOverrides)
    : ''
  const roiPointTransform = useMemo(
    () => scene
      ? createLeakPreviewPointTransform(scene, transformRules)
      : undefined,
    [scene, transformRules],
  )

  useEffect(() => {
    const previousCaseId = previousActiveCaseIdRef.current
    previousActiveCaseIdRef.current = activeCadCaseId
    if (previousCaseId === null || previousCaseId === activeCadCaseId) return
    const targetCase = cadCases.find(
      (item) => item.caseId === activeCadCaseId,
    )
    leakPreviewStore.getState().restoreProjectState(
      targetCase?.leakPreviewState,
      targetCase?.leakPreviewResult,
    )
    suppressedCaseJobIdRef.current = targetCase?.latestJobId ?? null
    suppressedCaseRunIdRef.current = targetCase?.latestResult?.run_id ?? null
    setRayTraceResultOpen(false)
  }, [activeCadCaseId, cadCases])

  useEffect(() => {
    // Preview persistence can update the case after this render. Never restore
    // an older render snapshot over the live source selection/results.
    const current = workspaceStore.getState()
    if (current.activeCadCaseId !== activeCadCaseId) return
    const active = current.cadCases.find((item) => item.caseId === activeCadCaseId)
    if (!active?.leakPreviewState) return
    if (previewSignature(snapshotLeakPreviewProjectState()) !== previewSignature(active.leakPreviewState)) {
      leakPreviewStore.getState().restoreProjectState(active.leakPreviewState, active.leakPreviewResult)
    }
  }, [activeCadCaseId, cadCases])

  useEffect(() => {
    if (!scene || !roiScopes.some((scope) => scope.components.length === 0)) {
      return
    }
    let changed = false
    const remapped = roiScopes.map((scope) => {
      if (scope.components.length > 0) return scope
      const faceIds = scope.clipBox
        ? resolveFacesInRoiBox(scene, scope.clipBox, [], [], roiPointTransform)
        : scope.point
          ? [resolveNearestVisibleFace(scene, scope.point, [], [], roiPointTransform)].filter(
              (faceId): faceId is number => faceId !== null,
            )
          : []
      const components = groupRoiFacesByComponent(
        scene,
        faceIds,
        nameOverrides,
        roiPointTransform,
      )
      if (components.length > 0) changed = true
      return {
        ...scope,
        components,
      }
    })
    if (changed) actions.setRoiScopes(remapped)
  }, [actions, nameOverrides, roiPointTransform, roiScopes, scene])

  useEffect(() => {
    const savedCaseResult = cadCases.find(
      (item) => item.caseId === activeCadCaseId,
    )?.latestResult
    setDisplayedRayTraceResult(
      savedCaseResult ?? restoredRayTraceResult ?? null,
    )
  }, [activeCadCaseId, cadCases, restoredRayTraceResult])

  useEffect(() => {
    if (!rayTraceResult) {
      return
    }
    setDisplayedRayTraceResult(rayTraceResult)
    if (savedActiveCaseResult?.run_id !== rayTraceResult.run_id) {
      actions.setActiveCadCaseResult(rayTraceResult)
    }
    const restoredByCaseSwitch =
      (activeRayTraceJobId !== null &&
        activeRayTraceJobId === suppressedCaseJobIdRef.current) ||
      rayTraceResult.run_id === suppressedCaseRunIdRef.current
    if (restoredByCaseSwitch) {
      suppressedCaseJobIdRef.current = null
      suppressedCaseRunIdRef.current = null
      lastOpenedResultRunIdRef.current = rayTraceResult.run_id
      return
    }
    if (lastOpenedResultRunIdRef.current === rayTraceResult.run_id) return
    lastOpenedResultRunIdRef.current = rayTraceResult.run_id
    if (rayTraceConfig.auto_convergence) {
      const target = rayTraceConfig.convergence_target_percent ?? 5
      const enabledReceiverMetrics = receivers
        .filter((receiver) => receiver.enabled)
        .map((receiver) => {
          const value = rayTraceResult.metrics[receiver.receiver_id]
          return value && typeof value === 'object'
            ? (value as Record<string, unknown>)
            : {}
        })
      const converged =
        enabledReceiverMetrics.length > 0 &&
        enabledReceiverMetrics.every(
          (metric) => receiverMeetsStatisticalTarget(metric, target, true),
        )
      const baseRayCount = emitters
        .filter((emitter) => emitter.enabled)
        .reduce((sum, emitter) => sum + Math.max(1, emitter.ray_count), 0)
      const currentMultiplier =
        baseRayCount > 0 ? rayTraceResult.total_rays / baseRayCount : 1
      const reachedMaximum =
        currentMultiplier >= (rayTraceConfig.max_convergence_multiplier ?? 8)
      if (!converged && !reachedMaximum) {
        setActiveSection('ray-tracing')
        setRayTraceResultOpen(true)
        return
      }
    }
    setActiveSection('result')
    setRayTraceResultOpen(true)
  }, [actions, activeRayTraceJobId, emitters, rayTraceConfig, rayTraceResult, receivers, savedActiveCaseResult?.run_id])

  const openFeatureNotice = (
    title: string,
    description: string,
    action?: 'select-gpu',
  ) => {
    if (document.activeElement instanceof HTMLElement) {
      noticeReturnFocusRef.current = document.activeElement
    }
    setNoticeDialog({ title, description, action })
  }

  useEffect(() => {
    if (!pendingProject || !activeCad || !scene) return

    try {
      assertCompatibleProjectLibrary(workspaceStore.getState(), pendingProject.workspace)
    } catch (error) {
      setPendingProject(null)
      openFeatureNotice('BITSAM 프로젝트 불러오기 실패', error instanceof Error ? error.message : String(error))
      return
    }

    if (activeCadCaseId && pendingProject.case_metadata) {
      actions.updateCadCaseMetadata(
        activeCadCaseId,
        pendingProject.case_metadata.name ?? '',
        pendingProject.case_metadata.note ?? '',
      )
    }

    const restoredLegacyCpu =
      pendingProject.workspace.rayTraceConfig.compute_backend === undefined

    const compatibility = compareBitsamProjectScene(
      pendingProject,
      scene,
      activeCad,
    )
    if (!compatibility.compatible) {
      const attemptKey = `${pendingProject.saved_at}:${scene.metadata.scene_token}`
      if (projectLoadAttemptRef.current === attemptKey) return
      projectLoadAttemptRef.current = attemptKey
      const settingsOnly = createBitsamSettingsOnlyState(pendingProject)
      actions.restoreProjectState(settingsOnly.workspace)
      const sameCadFamily =
        activeCad.displayName.toLocaleLowerCase() ===
          pendingProject.cad.display_name.toLocaleLowerCase() &&
        scene.metadata.component_count ===
          pendingProject.cad.fingerprint.component_count
      const restoredArchivedResult =
        sameCadFamily && pendingProject.analysis_result
          ? pendingProject.analysis_result
          : null
      actions.setRestoredRayTraceResult(restoredArchivedResult)
      setLoadedProjectSource(pendingProject)
      setPendingProject(null)
      openFeatureNotice(
        restoredLegacyCpu
          ? 'CPU 모드로 설정 조건을 불러왔습니다'
          : '설정 조건만 불러왔습니다',
        [
          '저장 당시 CAD와 현재 CAD의 Surface 구조가 달라 형상 연결 항목은 제외했습니다.',
          'Ray 개수, 최대 반사 횟수, 종료 조건, Stored path 저장 한도 및 표시 조건을 복원했습니다.',
          `Datum emitter ${settingsOnly.restoredDatumEmitters}개 / Datum receiver ${settingsOnly.restoredDatumReceivers}개를 복원했습니다.`,
          `CAD Component·Face·ROI 연결 항목 ${settingsOnly.skippedGeometryItems}개는 잘못된 면 연결을 방지하기 위해 제외했습니다.`,
          restoredArchivedResult
            ? '동일한 CAD 파일명과 Component 구성의 저장 결과 및 Stored Ray는 과거 결과 확인용으로 복원했습니다. 현재 형상과 Surface 번호가 다를 수 있으므로 Surface 기여도는 다시 계산해 주세요.'
            : pendingProject.analysis_result
              ? 'CAD 파일명이 달라 저장 결과와 Stored Ray는 현재 형상에 연결하지 않았습니다.'
              : '저장된 분석 결과는 없습니다.',
          ...compatibility.reasons.map((reason) => `불일치: ${reason}`),
          ...(restoredLegacyCpu
            ? ['이 프로젝트에는 계산 장치 설정이 없어 CPU로 복원했습니다.']
            : []),
        ].join('\n'),
        restoredLegacyCpu ? 'select-gpu' : undefined,
      )
      return
    }

    actions.restoreProjectState(pendingProject.workspace)
    if (activeCadCaseId) {
      actions.setCadCaseLeakPreviewState(
        activeCadCaseId,
        pendingProject.leak_preview,
      )
      actions.setCadCaseLeakPreviewResult(activeCadCaseId, pendingProject.preview_result)
    }
    leakPreviewStore.getState().restoreProjectState(
      pendingProject.leak_preview,
      pendingProject.preview_result,
    )
    actions.setRestoredRayTraceResult(
      pendingProject.analysis_result ?? null,
    )
    if (pendingProject.preview_result && !pendingProject.analysis_result) setActiveSection('leak-preview')
    setLoadedProjectSource(pendingProject)
    setPendingProject(null)
    projectLoadAttemptRef.current = ''
    if (!restoredLegacyCpu) {
      setProjectFileNotice({
        operation: 'load',
        fileName: bitsamDownloadFileName(pendingProject),
        includesCad: true,
        includesResult: !!(pendingProject.analysis_result || pendingProject.preview_result),
        notes: compatibility.warnings,
      })
      return
    }
    openFeatureNotice(
      restoredLegacyCpu
        ? 'CPU 모드로 프로젝트를 불러왔습니다'
        : 'BITSAM 프로젝트 불러오기 완료',
      [
        `${pendingProject.project_name} 설정을 현재 CAD에 복원했습니다.`,
        'ROI, Component 상태, Transform, Material, Emitter, Receiver와 Ray Tracing 설정이 적용되었습니다.',
        ...compatibility.warnings,
        ...(restoredLegacyCpu
          ? ['이전 프로젝트에 계산 장치 설정이 없어 CPU로 안전하게 복원했습니다. GPU를 사용하려면 아래 버튼으로 명시적으로 선택하세요.']
          : []),
      ].join('\n'),
      restoredLegacyCpu ? 'select-gpu' : undefined,
    )
  }, [actions, activeCad, activeCadCaseId, pendingProject, scene])

  const handleSaveWorkspace = async () => {
    const snapshot = workspaceStore.getState()
    if (!snapshot.activeCadCaseId || snapshot.cadCases.length === 0) {
      openFeatureNotice(
        '저장할 Case가 없습니다',
        'CAD 모델을 불러온 뒤 Workspace를 저장해 주세요.',
      )
      return
    }

    const name = loadedWorkspaceName?.trim() || workspaceProjectName(snapshot.cadCases)
    const activeCase = snapshot.cadCases.find(item => item.caseId === snapshot.activeCadCaseId)
    const savedAt = new Date()
    const fileName = cadExportFilename(activeCase?.cad.displayName || activeCase?.cad.path, 'bitsam', savedAt)
    const destination = await chooseWorkspaceSaveTarget(fileName)
    if (destination.handle === null) return
    const cases: PortableWorkspaceSaveCase[] = []
    for (let index = 0; index < snapshot.cadCases.length; index += 1) {
      const item = snapshot.cadCases[index]
      const accessoryPaths = (item.accessoryCads ?? [])
        .filter((accessory) => accessory.visible)
        .map((accessory) => accessory.cad.path)
      setProjectProgress(
        `Workspace 준비 중 · ${index + 1}/${snapshot.cadCases.length} · ${item.name || item.cad.displayName}`,
      )
      const caseScene = await apiClient.getScene(
        item.cad.path,
        undefined,
        accessoryPaths,
      )
      if (item.caseId === snapshot.activeCadCaseId) {
        queryClient.setQueryData(
          apiQueryKeys.scene(item.cad.path, accessoryPaths),
          caseScene,
        )
      }
      const caseSnapshot = workspaceSnapshotForCase(snapshot, item)
      const project = createBitsamProject(
        caseScene,
        caseSnapshot,
        savedAt,
        item.caseId === snapshot.activeCadCaseId
          ? displayedRayTraceResult ?? item.latestResult
          : item.latestResult,
        item.caseId === snapshot.activeCadCaseId
          ? snapshotLeakPreviewProjectState()
          : item.leakPreviewState,
        item.caseId === snapshot.activeCadCaseId ? snapshotLeakPreviewResult() : item.leakPreviewResult,
      )
      project.case_metadata = {
        ...project.case_metadata,
        setup_links: item.setupLinks
          ? Object.fromEntries(Object.entries(item.setupLinks).filter(([, sourceId]) => sourceId)) : undefined,
      }
      cases.push({
        caseId: item.caseId,
        order: item.order,
        name: item.name,
        note: item.note,
        visible: item.visible,
        cadPath: item.cad.path,
        accessoryCads: structuredClone(item.accessoryCads ?? []),
        project,
      })
    }

    const saved = await savePortableWorkspace(
      name,
      snapshot.activeCadCaseId,
      cases,
      setProjectProgress,
      undefined,
      destination,
      fileName,
    )
    if (activeCase) {
      const activeAccessoryPaths = (activeCase.accessoryCads ?? [])
        .filter((accessory) => accessory.visible)
        .map((accessory) => accessory.cad.path)
      try {
        const refreshedScene = await apiClient.getScene(
          activeCase.cad.path,
          undefined,
          activeAccessoryPaths,
        )
        queryClient.setQueryData(
          apiQueryKeys.scene(activeCase.cad.path, activeAccessoryPaths),
          refreshedScene,
        )
      } catch {
        void queryClient.invalidateQueries({
          queryKey: apiQueryKeys.scene(
            activeCase.cad.path,
            activeAccessoryPaths,
          ),
          exact: true,
        }).catch(() => undefined)
      }
    }
    if (!saved.cancelled) {
      setProjectFileNotice({
        operation: 'save',
        fileName,
        includesCad: true,
        includesResult: cases.some((item) => !!(item.project.analysis_result || item.project.preview_result)),
        downloadStarted: !!saved.downloaded,
        caseCount: saved.caseCount ?? cases.length,
        traceWarnings: saved.traceCached === false ? [omittedTraceWarning] : undefined,
      })
    }
  }

  const handleSaveProject = async () => {
    if (document.activeElement instanceof HTMLElement) {
      projectFileReturnFocusRef.current = document.activeElement
    }
    if ((!activeCad || !scene) && !canReuseLoadedProjectReference) {
      openFeatureNotice(
        '저장할 CAD가 없습니다',
        'CAD 모델을 불러온 뒤 BITSAM 프로젝트를 저장해 주세요.',
      )
      return
    }

    try {
      if (requiresWorkspacePackage) {
        await handleSaveWorkspace()
        return
      }
      const project = activeCad && scene
        ? createBitsamProject(
            scene,
            workspaceStore.getState(),
            new Date(),
            displayedRayTraceResult,
            snapshotLeakPreviewProjectState(),
            snapshotLeakPreviewResult(),
          )
        : createBitsamProjectFromLoadedProject(
            loadedProjectSource!,
            workspaceStore.getState(),
            new Date(),
            displayedRayTraceResult,
            snapshotLeakPreviewProjectState(),
            snapshotLeakPreviewResult(),
          )
      if (activeCad && scene) {
        setProjectProgress('저장 위치 선택 중…')
        const saved = await savePortableProject(project, scene.metadata.scene_token, setProjectProgress)
        if (!saved.cancelled) setProjectFileNotice({
          operation: 'save',
          fileName: bitsamDownloadFileName(project),
          includesCad: true,
          includesResult: !!(project.analysis_result || project.preview_result),
          downloadStarted: !!saved.downloaded,
          traceWarnings: saved.traceCached === false ? [omittedTraceWarning] : undefined,
        })
        return
      }
      const saveResult = await saveBitsamProject(project)
      if (saveResult === 'cancelled') return
      setProjectFileNotice({
        operation: 'save',
        fileName: bitsamDownloadFileName(project),
        includesCad: false,
        includesResult: !!(project.analysis_result || project.preview_result),
        downloadStarted: saveResult !== 'picked',
      })
    } catch (error) {
      openFeatureNotice(
        'BITSAM 프로젝트 저장 실패',
        error instanceof Error
          ? error.message
          : '알 수 없는 오류가 발생했습니다.',
      )
    } finally {
      setProjectProgress('')
    }
  }

  const applyPortableWorkspace = (
    restored: PortableWorkspaceRestore,
    fileName: string,
  ) => {
    const sortedCases = [...restored.cases].sort(
      (left, right) => left.order - right.order,
    )
    const activeRestoredCase =
      sortedCases.find((item) => item.caseId === restored.activeCaseId) ??
      sortedCases[0]
    if (!activeRestoredCase) {
      throw new Error('Workspace에 복원할 Case가 없습니다.')
    }

    // Build and validate the complete replacement in an isolated store first.
    // The live Workspace is changed once, only after every Case was restored.
    const stagedStore = createWorkspaceStore()
    const stagedActions = stagedStore.getState().actions
    const restoredCaseIds = new Map<string, string>()
    for (const item of sortedCases) {
      stagedActions.addCadCase(item.cad)
      const newCaseId = stagedStore.getState().activeCadCaseId
      if (!newCaseId) {
        throw new Error(
          `${item.name || item.cad.displayName} Case를 만들지 못했습니다.`,
        )
      }
      restoredCaseIds.set(item.caseId, newCaseId)
      stagedActions.restoreCadCaseAccessories(newCaseId, item.accessoryCads)
      stagedActions.setCadCaseLeakPreviewState(
        newCaseId,
        item.project.leak_preview,
      )
      stagedActions.setCadCaseLeakPreviewResult(newCaseId, item.project.preview_result)
      stagedActions.updateCadCaseMetadata(
        newCaseId,
        item.name ?? item.project.case_metadata?.name ?? '',
        item.note ?? item.project.case_metadata?.note ?? '',
      )
      stagedActions.restoreProjectState(item.project.workspace)
      stagedActions.setRestoredRayTraceResult(
        item.project.analysis_result ?? null,
      )
      if (item.project.analysis_result) {
        stagedActions.setActiveCadCaseResult(item.project.analysis_result)
      }
    }

    // Workspace IDs are regenerated on import; reconnect only sources in this bundle.
    stagedStore.setState((state) => ({
      cadCases: state.cadCases.map((item) => {
        const saved = sortedCases.find((entry) => restoredCaseIds.get(entry.caseId) === item.caseId)
        const links = saved?.project.case_metadata?.setup_links
        if (!links) return item
        return { ...item, setupLinks: Object.fromEntries(Object.entries(links).flatMap(([section, sourceId]) => {
          const remapped = sourceId ? restoredCaseIds.get(sourceId) : undefined
          return remapped && remapped !== item.caseId ? [[section, remapped]] : []
        })) }
      }),
    }))
    const visibleRestoredCase = sortedCases.find((item) => item.visible)
    const visibleCaseId = visibleRestoredCase
      ? restoredCaseIds.get(visibleRestoredCase.caseId)
      : null
    const lastCaseId = restoredCaseIds.get(sortedCases.at(-1)!.caseId)
    if (visibleCaseId) {
      stagedActions.setCadCaseVisible(visibleCaseId, true)
    } else if (lastCaseId) {
      stagedActions.setCadCaseVisible(lastCaseId, false)
    }

    const activeCaseId = restoredCaseIds.get(activeRestoredCase.caseId)
    if (activeCaseId) stagedActions.setActiveCadCase(activeCaseId)
    const { actions: _stagedActions, ...stagedSnapshot } = stagedStore.getState()

    for (const item of sortedCases) {
      if (!item.scene) continue
      const accessoryPaths = item.accessoryCads
        .filter((accessory) => accessory.visible)
        .map((accessory) => accessory.cad.path)
      queryClient.setQueryData(
        apiQueryKeys.scene(item.cad.path, accessoryPaths),
        item.scene,
      )
    }

    actions.replaceWorkspaceSnapshot(stagedSnapshot)
    setPendingProject(null)
    setLoadedWorkspaceName(restored.workspaceName?.trim() || null)
    leakPreviewStore.getState().restoreProjectState(
      activeRestoredCase.project.leak_preview,
      activeRestoredCase.project.preview_result,
    )
    const activeResult = activeRestoredCase.project.analysis_result ?? null
    setLoadedProjectSource(activeRestoredCase.project)
    setDisplayedRayTraceResult(activeResult)
    setActiveSection(activeResult ? 'result' : activeRestoredCase.project.preview_result ? 'leak-preview' : 'model-import')
    setProjectFileNotice({
      operation: 'load',
      fileName,
      includesCad: true,
      includesResult: restored.cases.some(
        (item) => !!(item.project.analysis_result || item.project.preview_result),
      ),
      caseCount: restored.cases.length,
      traceWarnings: restored.cases.flatMap((item) => item.traceBindingError
        ? [traceBindingWarning(item.traceBindingError, item.name || item.cad.displayName)] : []),
      notes: [
        ...(restored.cases.some((item) => !item.traceCached && !item.traceBindingError)
          ? ['일부 Case의 정밀 해석 형상은 첫 해석 시 준비합니다.'] : []),
      ],
    })
  }

  const loadPortableFile = async (file: File) => {
    const restored = await loadPortableBundle(file, setProjectProgress)
    if ('cases' in restored) {
      applyPortableWorkspace(restored, file.name)
      return
    }
    assertCompatibleProjectLibrary(workspaceStore.getState(), restored.project.workspace)
    queryClient.setQueryData(
      apiQueryKeys.scene(restored.cad.path),
      restored.scene,
    )
    setPendingProject(null)
    setLoadedWorkspaceName(null)
    actions.addCadCase(restored.cad)
    const restoredCaseId = workspaceStore.getState().activeCadCaseId
    if (restoredCaseId && restored.project.case_metadata) {
      actions.updateCadCaseMetadata(
        restoredCaseId,
        restored.project.case_metadata.name ?? '',
        restored.project.case_metadata.note ?? '',
      )
    }
    if (restoredCaseId) {
      actions.setCadCaseLeakPreviewState(
        restoredCaseId,
        restored.project.leak_preview,
      )
      actions.setCadCaseLeakPreviewResult(restoredCaseId, restored.project.preview_result)
    }
    actions.restoreProjectState(restored.project.workspace)
    leakPreviewStore.getState().restoreProjectState(
      restored.project.leak_preview,
      restored.project.preview_result,
    )
    actions.setRestoredRayTraceResult(restored.project.analysis_result ?? null)
    if (restored.project.analysis_result) {
      actions.setActiveCadCaseResult(restored.project.analysis_result)
    }
    setLoadedProjectSource(restored.project)
    setDisplayedRayTraceResult(restored.project.analysis_result ?? null)
    setActiveSection(
      restored.project.analysis_result ? 'result' : restored.project.preview_result ? 'leak-preview' : 'model-import',
    )
    setProjectFileNotice({
      operation: 'load',
      fileName: file.name,
      includesCad: true,
      includesResult: !!(restored.project.analysis_result || restored.project.preview_result),
      traceWarnings: restored.traceBindingError ? [traceBindingWarning(restored.traceBindingError)] : undefined,
      notes: restored.traceBindingError || restored.traceCached ? [] : ['정밀 해석 형상은 첫 해석 시 준비합니다.'],
    })
  }

  const handleLoadProject = async (
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file) return

    try {
      if (await isPortableProject(file)) {
        if (cadCases.length > 0) {
          setPendingWorkspaceRestore(file)
          return
        }
        await loadPortableFile(file)
        return
      }
      const project = await readBitsamProjectFile(file)
      assertCompatibleProjectLibrary(workspaceStore.getState(), project.workspace)
      projectLoadAttemptRef.current = ''
      setPendingProject(project)
      if (!activeCad || !scene) {
        openFeatureNotice(
          'BITSAM 프로젝트를 읽었습니다',
          `${project.cad.display_name} CAD 파일을 Import하면 저장된 설정을 자동으로 복원합니다.`,
        )
      }
    } catch (error) {
      setPendingProject(null)
      openFeatureNotice(
        'BITSAM 프로젝트 불러오기 실패',
        error instanceof Error
          ? error.message
          : '파일을 읽는 중 알 수 없는 오류가 발생했습니다.',
      )
    } finally {
      setProjectProgress('')
    }
  }

  const openComponentDialog = (
    type: ComponentDialogType,
    request: ComponentEditorRequest,
  ) => {
    componentReturnFocusRef.current = request.returnFocusElement
    setComponentDialog({
      type,
      componentId: request.componentId,
      surfaceOnly: request.surfaceOnly,
    })
  }

  const handleCopyAnalysisSetup = async () => {
    if (!scene || copySetupTargetIds.length === 0 || (!copySetupAll && copySetupSections.length === 0)) return
    const abortController = new AbortController()
    copySetupAbortRef.current = abortController
    setCopySetupPending(true)
    setCopySetupProgress('Preparing Component metadata...')
    try {
      const selectedCases = cadCases.filter((item) =>
        copySetupTargetIds.includes(item.caseId),
      )
      const sourceMetadata =
        cadCases.find((item) => item.caseId === activeCadCaseId)
          ?.componentMatchMetadata ?? sceneComponentMatchMetadata(scene)
      const successful: Array<{
        item: (typeof selectedCases)[number]
        match: ReturnType<typeof matchSetupComponents>
      }> = []
      const failedCases: string[] = []

      for (let index = 0; index < selectedCases.length; index += 1) {
        if (abortController.signal.aborted) return
        const item = selectedCases[index]
        const caseName =
          item.name || item.cad.displayName || `Case ${index + 1}`
        setCopySetupProgress(
          `${index + 1} / ${selectedCases.length} · ${caseName}`,
        )
        // Yield once so the progress label paints before any legacy Scene
        // fallback. Normal imported Cases already have lightweight metadata.
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
        try {
          if (!copySetupAll) {
            successful.push({ item, match: matchSetupComponents({ components: [] }, { components: [] }) })
            continue
          }
          let targetMetadata = item.componentMatchMetadata
          if (!targetMetadata || targetMetadata.length === 0) {
            // Compatibility path for a Case created before metadata capture.
            // Process one full Scene at a time so large meshes never coexist.
            const targetScene = await apiClient.getScene(item.cad.path, {
              signal: abortController.signal,
            })
            targetMetadata = sceneComponentMatchMetadata(targetScene)
            actions.setCadCaseComponentMatchMetadata(
              item.caseId,
              targetMetadata,
            )
          }
          successful.push({
            item,
            match: matchSetupComponents(
              { components: sourceMetadata },
              { components: targetMetadata },
            ),
          })
        } catch (error) {
          if (abortController.signal.aborted) return
          failedCases.push(caseName)
          console.warn(`Copy Setup metadata failed for ${caseName}`, error)
        }
      }
      if (successful.length === 0) {
        openFeatureNotice(
          'Copy Setup Failed',
          `대상 CAD Scene을 불러오지 못했습니다.${
            failedCases.length > 0
              ? `\n확인 필요: ${failedCases.join(', ')}`
              : ''
          }`,
        )
        return
      }

      const copyTargets: CopySetupTarget[] = successful.map(
        ({ item, match }) => ({
          caseId: item.caseId,
          componentIdMap: match.componentIdMap,
        }),
      )
      actions.copyActiveSetupToCases(copyTargets, copySetupAll ? undefined : copySetupSections)
      const sourceState = workspaceStore.getState()
      const matchedComponents = successful.reduce(
        (sum, item) => sum + item.match.matched,
        0,
      )
      const unmatchedComponents = successful.reduce(
        (sum, item) => sum + item.match.unmatched,
        0,
      )
      const matchBreakdown = successful.reduce(
        (totals, item) => ({
          name: totals.name + item.match.breakdown.name,
          geometry: totals.geometry + item.match.breakdown.geometry,
          componentId:
            totals.componentId + item.match.breakdown.componentId,
          orderedFallback:
            totals.orderedFallback + item.match.breakdown.orderedFallback,
        }),
        { name: 0, geometry: 0, componentId: 0, orderedFallback: 0 },
      )
      const faceSpecificSkipped =
        successful.length *
        (sourceState.materialAssignments.filter(
          (assignment) => assignment.targetType === 'faces',
        ).length +
          sourceState.transformRules.filter(
            (rule) => rule.targetType === 'faces',
          ).length)
      const surfaceEmittersToReselect =
        successful.length *
        sourceState.emitters.filter(
          (emitter) => emitter.emitter_type === 'face',
        ).length
      setCopySetupOpen(false)
      setCopySetupTargetIds([])
      openFeatureNotice(
        'Copy Setup Complete',
        [
          `${successful.length}개 Case에 ${copySetupAll ? '전체 설정' : copySetupSections.map((section) => copySetupLabels[section]).join(' · ')} 적용을 완료했습니다. ALLOWED/BLOCK/ACC 선택 항목은 원본과 연결됩니다.`,
          ...(copySetupAll ? [
          `Component 연결: ${matchedComponents}개 일치 / ${unmatchedComponents}개 불일치 제외`,
          `매칭 기준: 이름 ${matchBreakdown.name} / 형상 ${matchBreakdown.geometry} / Component ID ${matchBreakdown.componentId} / 동일 순서 ${matchBreakdown.orderedFallback}`,
          `Face 종속 Material·Transform: ${faceSpecificSkipped}개 안전을 위해 제외`,
          `CAD Surface Emitter: ${surfaceEmittersToReselect}개 Face 재선택 필요`,
          'ROI는 좌표 기준으로 재매핑되며 Hidden/Delete 상태와 기존 Ray 결과는 복사하지 않습니다.',
          ] : sourceState.emitters.some((emitter) => emitter.emitter_type === 'face') && copySetupSections.includes('emitters') ? ['CAD Surface Emitter는 대상 Face를 다시 선택해야 합니다.'] : []),
          ...(failedCases.length > 0
            ? [`Scene 로드 실패로 제외된 Case: ${failedCases.join(', ')}`]
            : []),
        ].join('\n'),
      )
    } catch (error) {
      openFeatureNotice(
        'Copy Setup Failed',
        error instanceof Error
          ? error.message
          : '설정을 복사하는 중 알 수 없는 오류가 발생했습니다.',
      )
    } finally {
      if (copySetupAbortRef.current === abortController) {
        copySetupAbortRef.current = null
      }
      setCopySetupPending(false)
      setCopySetupProgress('')
    }
  }

  const updateWorkflowSidebarWidth = (width: number) => {
    setWorkflowSidebarWidth(clampWorkflowSidebarWidth(width))
  }

  const handleWorkflowSidebarWidthToggle = () => {
    setWorkflowSidebarWidth((current) =>
      clampWorkflowSidebarWidth(
        current > WORKFLOW_SIDEBAR_DEFAULT_WIDTH + 24
          ? WORKFLOW_SIDEBAR_DEFAULT_WIDTH
          : WORKFLOW_SIDEBAR_WIDE_WIDTH,
      ),
    )
  }

  const handleWorkflowSidebarResizePointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    workflowSidebarResizeStartRef.current = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      width: workflowSidebarWidth,
    }
    setIsWorkflowSidebarResizing(true)
  }

  const handleWorkflowSidebarResizePointerMove = (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    const start = workflowSidebarResizeStartRef.current
    if (!start || start.pointerId !== event.pointerId) return
    updateWorkflowSidebarWidth(start.width + event.clientX - start.clientX)
  }

  const finishWorkflowSidebarResize = (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    const start = workflowSidebarResizeStartRef.current
    if (!start || start.pointerId !== event.pointerId) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    workflowSidebarResizeStartRef.current = null
    setIsWorkflowSidebarResizing(false)
  }

  const handleWorkflowSidebarResizeKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    const step = event.shiftKey ? 32 : 16
    let nextWidth: number | undefined

    if (event.key === 'ArrowLeft') {
      nextWidth = workflowSidebarWidth - step
    } else if (event.key === 'ArrowRight') {
      nextWidth = workflowSidebarWidth + step
    } else if (event.key === 'Home') {
      nextWidth = WORKFLOW_SIDEBAR_MIN_WIDTH
    } else if (event.key === 'End') {
      nextWidth = workflowSidebarMaxWidth()
    }

    if (nextWidth === undefined) return
    event.preventDefault()
    updateWorkflowSidebarWidth(nextWidth)
  }

  return (
    <div className="grid min-h-svh w-full min-w-0 max-w-full grid-cols-[minmax(0,1fr)] bg-background text-foreground lg:h-svh lg:grid-rows-[3.25rem_minmax(0,1fr)] lg:overflow-hidden">
      {projectProgress && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-background/70 backdrop-blur-sm" role="status" aria-live="polite">
          <div className="flex items-center gap-3 rounded-xl border bg-card p-6 shadow-lg">
            <LoaderCircle className="size-5 animate-spin" />
            <span>{projectProgress}</span>
          </div>
        </div>
      )}
      <header className="sticky top-0 z-30 flex h-13 items-center justify-between border-b border-border bg-background/92 px-3 backdrop-blur-xl lg:static lg:px-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-primary/30 bg-primary/10 text-primary">
            <Box className="size-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold tracking-tight">
              TV Leakage Simulator
            </div>
            <div className="hidden text-xs text-muted-foreground sm:block">
              React workspace shell
            </div>
          </div>
          <Badge
            variant="outline"
            className="hidden border-primary/30 bg-primary/10 text-primary md:inline-flex"
          >
            v1.0.0 · React
          </Badge>
        </div>
        <div className="flex items-center gap-2">
          {receiverViewSweep.state ? <Button size="sm" variant="outline" onClick={() => receiverViewSweep.setOpen(true)}>{receiverViewSweep.isRunning ? `시야각 ${formatReceiverViewSweepProgress(receiverViewSweep.state.progress)}` : '시야각 결과'}</Button> : null}
          <input
            ref={projectFileInputRef}
            type="file"
            accept=".bitsam,application/vnd.bitsam+json,application/vnd.bitsam+zip"
            className="hidden"
            aria-label="BITSAM project file"
            onChange={handleLoadProject}
          />
          <Button
            variant="outline"
            size="sm"
            aria-label="Save BITSAM project"
            disabled={
              !!projectProgress || batchRayTracing.isRunning || receiverViewSweep.isRunning ||
              singleRayTraceRunning ||
              ((!activeCad || !scene) && !canReuseLoadedProjectReference)
            }
            title={
              (activeCad && scene) || canReuseLoadedProjectReference
                ? requiresWorkspacePackage
                  ? `전체 Workspace ${cadCases.length}개 Case의 CAD·설정·결과를 .bitsam 파일 하나로 저장`
                  : '현재 Case의 CAD·설정·결과를 .bitsam 파일 하나로 저장'
                : 'CAD를 먼저 불러와 주세요'
            }
            onClick={handleSaveProject}
          >
            <Save data-icon="inline-start" />
            <span className="hidden sm:inline">
              {requiresWorkspacePackage ? 'Save Workspace' : 'Save'}
            </span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            aria-label="Copy Setup"
            disabled={
              batchRayTracing.isRunning || receiverViewSweep.isRunning ||
              singleRayTraceRunning ||
              !activeCadCaseId ||
              cadCases.length < 2
            }
            title="현재 Case의 해석 설정을 다른 Case로 복사"
            onClick={() => {
              setCopySetupTargetIds([])
              setCopySetupOpen(true)
            }}
          >
            <Copy data-icon="inline-start" />
            <span className="hidden sm:inline">Copy Setup</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            aria-label="Load BITSAM project"
            disabled={
              !!projectProgress || batchRayTracing.isRunning || receiverViewSweep.isRunning ||
              singleRayTraceRunning
            }
            title=".bitsam 시뮬레이션 파일 불러오기"
            onClick={(event) => {
              projectFileReturnFocusRef.current = event.currentTarget
              projectFileInputRef.current?.click()
            }}
          >
            <FolderOpen data-icon="inline-start" />
            <span className="hidden sm:inline">Load</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            aria-label={
              theme === 'light'
                ? 'Switch to dark mode'
                : 'Switch to light mode'
            }
            title={
              theme === 'light'
                ? 'Dark mode로 변경'
                : 'Light mode로 변경'
            }
            onClick={() =>
              setTheme((current) =>
                current === 'light' ? 'dark' : 'light',
              )
            }
          >
            {theme === 'light' ? (
              <Moon data-icon="inline-start" />
            ) : (
              <Sun data-icon="inline-start" />
            )}
            <span className="hidden xl:inline">
              {theme === 'light' ? 'Dark' : 'Light'}
            </span>
          </Button>
          <div className="hidden items-center gap-1.5 text-xs text-muted-foreground sm:flex">
            <CircleDot className="size-3 text-primary" aria-hidden="true" />
            API layer ready
          </div>
          <Button
            variant="outline"
            size="sm"
            aria-label="Manual Guide"
            onClick={() =>
              openFeatureNotice(
                'Manual Guide',
                '시뮬레이터 완성 후 전체 작업 순서, 각 Step과 버튼의 기능, 입력 조건 및 결과 해석 가이드를 연결할 예정입니다.',
              )
            }
          >
            <BookOpen data-icon="inline-start" />
            <span className="hidden sm:inline">Manual Guide</span>
          </Button>
        </div>
      </header>

      <div
        className="relative grid min-h-0 min-w-0 grid-cols-1 lg:grid-cols-[var(--workflow-sidebar-width)_minmax(0,1fr)]"
        data-simulator-workspace-layout
        style={
          {
            '--workflow-sidebar-width': `${workflowSidebarWidth}px`,
          } as CSSProperties
        }
      >
        <WorkflowSidebar
          onSaveProject={handleSaveProject}
          activeSection={activeSection}
          onActiveSectionChange={setActiveSection}
          isWide={
            workflowSidebarWidth > WORKFLOW_SIDEBAR_DEFAULT_WIDTH + 24
          }
          onToggleWidth={handleWorkflowSidebarWidthToggle}
          scene={scene}
          cameraFrame={viewerCameraFrame}
          isSceneLoading={sceneQuery.isPending && activeCad !== null}
          sceneErrorMessage={sceneErrorMessage}
          rayTraceJob={rayTraceJob}
          rayTraceResult={displayedRayTraceResult}
          autoConvergenceCancelToken={autoConvergenceCancelToken}
          batchRayTracingRunning={batchRayTracing.isRunning || receiverViewSweep.isRunning}
          receiverViewSweepRunning={receiverViewSweep.isRunning}
          onRunReceiverViewSweep={(id) => { if (scene) void receiverViewSweep.run(id, scene) }}
          onOpenReceiverViewSweep={receiverViewSweep.state ? () => receiverViewSweep.setOpen(true) : undefined}
          onOpenReceiverViewReport={receiverViewSweep.reports.length ? () => receiverViewSweep.setReportOpen(true) : undefined}
          batchRayTracingProgress={receiverViewSweep.isRunning ? receiverViewSweep.state?.progress ?? 0 : batchRayTracing.state.progress}
          onOpenBatchRayTracing={() => {
            if (receiverViewSweep.isRunning) { receiverViewSweep.setOpen(true); return }
            batchRayTracing.openDialog(
              [...cadCases]
                .sort((left, right) => left.order - right.order)
                .map((item) => item.caseId),
            )
          }}
          rayObjectEditRequest={rayObjectEditRequest}
          onRayObjectEditRequestHandled={() =>
            setRayObjectEditRequest(null)
          }
          onOpenRayTraceResult={() => {
            if (displayedRayTraceResult) setRayTraceResultOpen(true)
          }}
          onOpenLtValidation={() => setLtValidationOpen(true)}
          onEditMaterial={(request) =>
            openComponentDialog('material', request)
          }
          onEditTransform={(request) =>
            openComponentDialog('transform', request)
          }
          onDeleteComponent={(request) =>
            openComponentDialog('delete', request)
          }
        />
        <div
          className={`group absolute inset-y-0 z-20 hidden w-3 -translate-x-1/2 cursor-col-resize touch-none select-none outline-none lg:block ${
            isWorkflowSidebarResizing ? 'bg-primary/8' : ''
          }`}
          style={{ left: 'var(--workflow-sidebar-width)' }}
          role="separator"
          aria-label="왼쪽 메뉴 너비 조절"
          aria-orientation="vertical"
          aria-controls="workflow-sidebar"
          aria-valuemin={WORKFLOW_SIDEBAR_MIN_WIDTH}
          aria-valuemax={workflowSidebarMaxWidth()}
          aria-valuenow={workflowSidebarWidth}
          aria-valuetext={`${workflowSidebarWidth}px`}
          tabIndex={0}
          title="드래그하거나 방향키로 왼쪽 메뉴 너비 조절 · 더블클릭으로 기본 폭"
          onPointerDown={handleWorkflowSidebarResizePointerDown}
          onPointerMove={handleWorkflowSidebarResizePointerMove}
          onPointerUp={finishWorkflowSidebarResize}
          onPointerCancel={finishWorkflowSidebarResize}
          onLostPointerCapture={() => {
            workflowSidebarResizeStartRef.current = null
            setIsWorkflowSidebarResizing(false)
          }}
          onKeyDown={handleWorkflowSidebarResizeKeyDown}
          onDoubleClick={() =>
            updateWorkflowSidebarWidth(WORKFLOW_SIDEBAR_DEFAULT_WIDTH)
          }
        >
          <span
            className={`absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-[width,background-color,box-shadow] group-hover:w-0.5 group-hover:bg-primary/70 group-focus-visible:w-0.5 group-focus-visible:bg-primary group-focus-visible:shadow-[0_0_0_2px_color-mix(in_oklab,var(--primary)_25%,transparent)] ${
              isWorkflowSidebarResizing
                ? 'w-0.5 bg-primary'
                : 'bg-border'
            }`}
            aria-hidden="true"
          />
        </div>
        <ViewerWorkspace
          showingLeakPreview={activeSection === 'leak-preview'}
          scene={scene}
          cadModelVisible={activeCadCaseVisible}
          isSceneLoading={sceneQuery.isPending && activeCad !== null}
          sceneErrorMessage={sceneErrorMessage}
          onCameraFrameChange={setViewerCameraFrame}
          rayTraceResult={displayedRayTraceResult}
          rayTraceResultOpen={rayTraceResultOpen}
          receiverViewResults={scene && receiverViewSweep.scene?.metadata.scene_token === scene.metadata.scene_token
            ? receiverViewSweep.reports
            : undefined}
          onRayTraceResultOpenChange={(open) => {
            setRayTraceResultOpen(open)
            if (!open) {
              setAutoConvergenceCancelToken((current) => current + 1)
            }
          }}
          editingComponentId={
            componentDialog?.type === 'material' ||
            componentDialog?.type === 'transform'
              ? componentDialog.componentId
              : null
          }
          editingComponentMode={
            componentDialog?.type === 'material' ||
            componentDialog?.type === 'transform'
              ? componentDialog.type
              : null
          }
          onEditMaterial={(request) =>
            openComponentDialog('material', request)
          }
          onEditTransform={(request) =>
            openComponentDialog('transform', request)
          }
          onDeleteComponent={(request) =>
            openComponentDialog('delete', request)
          }
          onEditRayObject={(request) => {
            setActiveSection('ray-tracing')
            setRayObjectEditRequest(request)
          }}
        />
      </div>

      <LtValidationDialog open={ltValidationOpen} onOpenChange={setLtValidationOpen} />

      <ReceiverViewSweepDialog manager={receiverViewSweep} />
      <BatchRayTracingDialog
        manager={batchRayTracing}
        singleRayTraceRunning={singleRayTraceRunning}
      />

      <ConfirmationDialog
        open={pendingWorkspaceRestore !== null}
        onOpenChange={(open) => {
          if (!open) setPendingWorkspaceRestore(null)
        }}
        title="현재 Workspace를 교체할까요?"
        description={`선택한 파일이 전체 Workspace이면 현재 ${cadCases.length}개 Case와 저장되지 않은 변경 사항을 교체합니다. 단일 Case 패키지이면 현재 Workspace에 새 Case로 추가합니다.`}
        confirmLabel="Workspace 불러오기"
        cancelLabel="취소"
        destructive
        returnFocusRef={projectFileReturnFocusRef}
        onConfirm={() => {
          const file = pendingWorkspaceRestore
          if (!file) return
          setPendingWorkspaceRestore(null)
          void loadPortableFile(file).catch((error) => {
            openFeatureNotice(
              'BITSAM 프로젝트 불러오기 실패',
              error instanceof Error
                ? error.message
                : '프로젝트를 복원하지 못했습니다.',
            )
          }).finally(() => setProjectProgress(''))
        }}
      />

      <AppDialog
        open={copySetupOpen}
        onOpenChange={(open) => {
          if (!open) copySetupAbortRef.current?.abort()
          setCopySetupOpen(open)
        }}
        title="Copy Analysis Setup"
        help="활성 Case에서 선택한 항목을 대상 Case에 복사합니다. 선택 항목의 목록 전체를 교체하고 나머지 설정은 유지합니다. 전체 복사는 Component를 매칭하고 ROI를 재매핑합니다. ALLOWED/BLOCK은 원본 좌표로 적용하므로 Case의 원점과 배치가 같아야 합니다. ACC는 재업로드 없이 가져온 파일을 재사용합니다. ALLOWED/BLOCK/ACC는 원본 변경 시 자동 동기화합니다. 대상에서 직접 수정하거나 별도 IMPORT하면 해당 항목만 연결이 해제됩니다. 연결 해제 후에는 현재 값을 유지합니다. CAD Face 연결은 복사하지 않으며 Surface Emitter는 대상 Face를 다시 선택해야 합니다. ACC 목록 변경 시 Preview Source를 다시 선택해야 합니다."
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => {
                copySetupAbortRef.current?.abort()
                setCopySetupOpen(false)
              }}
            >
              {copySetupPending ? 'Cancel Copy' : 'Cancel'}
            </Button>
            <Button
              disabled={copySetupTargetIds.length === 0 || copySetupPending || (!copySetupAll && copySetupSections.length === 0)}
              onClick={() => void handleCopyAnalysisSetup()}
            >
              {copySetupPending
                ? (copySetupAll ? 'Checking Components...' : 'Copying...')
                : `Copy to ${copySetupTargetIds.length} Cases`}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="rounded-lg border border-primary/20 bg-primary/5 p-3">
            <div className="text-sm text-muted-foreground">Source Case</div>
            <div className="mt-1 text-base font-semibold">
              {cadCases.find((item) => item.caseId === activeCadCaseId)?.name ||
                cadCases.find((item) => item.caseId === activeCadCaseId)?.cad.displayName ||
                'Active Case'}
            </div>
          </div>
          {Object.entries(cadCases.find((item) => item.caseId === activeCadCaseId)?.setupLinks ?? {}).filter(([, sourceId]) => sourceId).map(([section, sourceId]) => (
            <div key={section} className="flex items-center justify-between gap-2 text-xs">
              <span>{copySetupLabels[section as LinkedSetupSection]} · {cadCases.find((item) => item.caseId === sourceId)?.name || cadCases.find((item) => item.caseId === sourceId)?.cad.displayName} 연결됨</span>
              <Button size="sm" variant="outline" disabled={copySetupPending} onClick={() => actions.unlinkCaseSetup(activeCadCaseId!, section as LinkedSetupSection)}>Unlink</Button>
            </div>
          ))}
          <fieldset className="space-y-2" disabled={copySetupPending}>
            <legend className="text-sm font-semibold">Copy / Link items</legend>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={copySetupAll} onChange={(event) => setCopySetupAll(event.currentTarget.checked)} />All setup
            </label>
            <div className="flex flex-wrap gap-4">
              {allCopySetupSections.map((section) => <label key={section} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={copySetupAll || copySetupSections.includes(section)}
                  onChange={(event) => {
                    const checked = event.currentTarget.checked
                    setCopySetupAll(false)
                    setCopySetupSections((current) => {
                      const selected = copySetupAll ? allCopySetupSections : current
                      return checked ? [...new Set([...selected, section])] : selected.filter((item) => item !== section)
                    })
                  }} />
                {copySetupLabels[section]}
              </label>)}
            </div>
          </fieldset>
          <p role="alert" className="text-xs text-amber-700 dark:text-amber-400">선택 항목의 기존 설정과 대상 Case의 Ray 결과가 교체됩니다.</p>
          <fieldset className="space-y-2" disabled={copySetupPending}>
            <legend className="text-sm font-semibold">Target Cases</legend>
            {cadCases
              .filter((item) => item.caseId !== activeCadCaseId)
              .map((item) => (
                <label
                  key={item.caseId}
                  className="flex cursor-pointer items-center gap-3 rounded-lg border border-border p-3 hover:border-primary/40 hover:bg-primary/5"
                >
                  <input
                    type="checkbox"
                    checked={copySetupTargetIds.includes(item.caseId)}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked
                      setCopySetupTargetIds((current) =>
                        checked
                          ? [...current, item.caseId]
                          : current.filter((caseId) => caseId !== item.caseId),
                      )
                    }}
                  />
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-semibold">
                      {item.name || `CASE ${String(item.order).padStart(2, '0')}`}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {item.cad.displayName}
                    </span>
                  </span>
                </label>
              ))}
          </fieldset>
          {copySetupPending && copySetupProgress ? (
            <div
              className="rounded-lg border border-primary/25 bg-primary/5 p-3 text-sm font-medium text-foreground"
              role="status"
            >
              Copying Setup · {copySetupProgress}
            </div>
          ) : null}
        </div>
      </AppDialog>

      <AppDialog
        open={noticeDialog !== null}
        onOpenChange={(open) => {
          if (!open) setNoticeDialog(null)
        }}
        title={noticeDialog?.title ?? 'Notice'}
        description={noticeDialog?.description}
        returnFocusRef={noticeReturnFocusRef}
        footer={
          <>
            <Button variant="outline" onClick={() => setNoticeDialog(null)}>
              Close
            </Button>
            {noticeDialog?.action === 'select-gpu' ? (
              <Button
                onClick={() => {
                  const current = workspaceStore.getState().rayTraceConfig
                  actions.setRayTraceConfig({
                    ...current,
                    compute_backend: 'gpu_cuda',
                    intersection_backend:
                      current.intersection_backend === 'brute_force'
                        ? 'bvh'
                        : current.intersection_backend,
                  })
                  setActiveSection('ray-tracing')
                  setNoticeDialog(null)
                }}
              >
                NVIDIA CUDA GPU 선택
              </Button>
            ) : null}
          </>
        }
      />

      <ProjectFileDialog
        notice={projectFileNotice}
        onClose={() => setProjectFileNotice(null)}
        returnFocusRef={projectFileReturnFocusRef}
      />

      <MaterialEditorDialog
        open={componentDialog?.type === 'material' && !componentDialog.surfaceOnly}
        onOpenChange={(open) => {
          if (!open) setComponentDialog(null)
        }}
        component={activeComponent}
        scene={scene}
        componentName={activeComponentName}
        returnFocusRef={componentReturnFocusRef}
      />

      <SurfacePropertyDialog
        initialTarget={componentDialog?.surfaceTarget ?? 'faces'}
        open={componentDialog?.type === 'material' && !!componentDialog.surfaceOnly}
        onOpenChange={(open) => { if (!open) setComponentDialog(null) }}
        component={activeComponent} scene={scene} componentName={activeComponentName}
        returnFocusRef={componentReturnFocusRef}
      />

      <TransformEditorDialog
        open={componentDialog?.type === 'transform'}
        onOpenChange={(open) => {
          if (!open) setComponentDialog(null)
        }}
        component={activeComponent}
        componentName={activeComponentName}
        returnFocusRef={componentReturnFocusRef}
      />

      <ConfirmationDialog
        open={componentDialog?.type === 'delete'}
        onOpenChange={(open) => {
          if (!open) setComponentDialog(null)
        }}
        title={`Delete ${activeComponentName || 'component'}?`}
        description="Viewer와 Ray Tracing 대상에서 제외하며 연결된 Material Assignment와 Transform Rule도 함께 정리합니다. CAD를 다시 Import하면 복원됩니다."
        confirmLabel="Delete component"
        cancelLabel="Cancel"
        destructive
        returnFocusRef={componentReturnFocusRef}
        onConfirm={() => {
          if (!activeComponent) return
          actions.deleteComponent(
            activeComponent.component_id,
            activeComponent.face_indices,
          )
          setComponentDialog(null)
        }}
      />
    </div>
  )
}

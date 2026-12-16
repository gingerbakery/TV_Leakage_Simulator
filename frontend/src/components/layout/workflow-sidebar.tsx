import { useEffect, useState } from 'react'
import type { RayTraceJob, RayTraceResult, ScenePayload } from '@/api'
import {
  ChevronDown,
  FileBox,
  Layers3,
  Lightbulb,
  Move3D,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  ScanSearch,
  Target,
  Workflow,
} from 'lucide-react'
import { Accordion as AccordionPrimitive } from 'radix-ui'

import { HelpTooltip } from '@/components/common'
import { CollapsibleSection } from '@/components/common/collapsible-section'
import { ModelImportCard } from '@/features/cad'
import {
  ComponentTreePanel,
  type ComponentEditorRequest,
} from '@/features/components'
import { MaterialAssignmentPanel } from '@/features/materials'
import { LeakPreviewPanel } from '@/features/leak-preview'
import { useLeakPreviewStore } from '@/features/leak-preview/leak-preview-store'
import {
  RayTracingPanel,
  type RayObjectEditRequest,
  type ViewerCameraFrame,
} from '@/features/raytracing'
import { ResultPanel } from '@/features/results'
import { RoiSelectionPanel } from '@/features/roi'
import { TransformRulePanel } from '@/features/transforms'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
} from '@/components/ui/accordion'
import { cn } from '@/lib/utils'
import { useWorkspaceStore, workspaceSelectors } from '@/stores'

function ActiveCadCaseLabel() {
  const cases = useWorkspaceStore(workspaceSelectors.cadCases)
  const activeId = useWorkspaceStore(workspaceSelectors.activeCadCaseId)
  const active = cases.find((item) => item.caseId === activeId)
  if (!active) return null
  return (
    <div className="rounded-lg border border-primary/25 bg-primary/7 px-3 py-2">
      <div className="text-sm font-semibold tracking-wide text-primary uppercase">
        Active · CASE {String(active.order).padStart(2, '0')}
      </div>
      <div className="mt-0.5 truncate text-sm font-medium">{active.cad.displayName}</div>
    </div>
  )
}

export type WorkflowSectionId =
  | 'model-import'
  | 'leak-preview'
  | 'components'
  | 'ray-tracing'
  | 'result'

type AppliedSettingsTab = 'material' | 'transform'

interface WorkflowSection {
  id: WorkflowSectionId
  step?: string
  label: string
  guide: string
  icon: typeof Target
}

interface WorkflowSidebarProps {
  activeSection: WorkflowSectionId
  onActiveSectionChange(section: WorkflowSectionId): void
  isWide: boolean
  onToggleWidth(): void
  scene?: ScenePayload
  cameraFrame: ViewerCameraFrame | null
  isSceneLoading?: boolean
  sceneErrorMessage?: string
  rayTraceJob?: RayTraceJob
  rayTraceResult?: RayTraceResult | null
  rayObjectEditRequest?: RayObjectEditRequest | null
  autoConvergenceCancelToken?: number
  batchRayTracingRunning?: boolean
  batchRayTracingProgress?: number
  onOpenBatchRayTracing?(): void
  onRunReceiverViewSweep?(receiverId: string): void
  onOpenReceiverViewSweep?(): void
  receiverViewSweepRunning?: boolean
  onRayObjectEditRequestHandled?(): void
  onOpenRayTraceResult(): void
  onOpenReceiverViewReport?(): void
  onOpenLtValidation?(): void
  onEditMaterial(request: ComponentEditorRequest): void
  onEditTransform(request: ComponentEditorRequest): void
  onDeleteComponent(request: ComponentEditorRequest): void
}

const workflowSections: WorkflowSection[] = [
  {
    id: 'model-import',
    step: '01',
    label: 'Model Import',
    guide:
      'STEP/STP, X_T/X_B, STL, OBJ 등 CAD 파일을 face 단위 mesh로 변환합니다. 가져온 뒤에는 원본 CAD 파일 없이도 현재 작업 상태를 .bitsam 프로젝트 파일로 저장해 나중에 다시 불러올 수 있습니다 (단, 같은 CAD를 다시 Import해야 기하가 맞물려 복원됩니다).',
    icon: FileBox,
  },
  {
    id: 'components',
    step: '02',
    label: 'Components',
    guide:
      'CAD의 부품(component) 목록입니다. 표시/숨김, 해석 제외 여부를 토글하고, 각 행의 아이콘으로 부품 단위 Material(재질)과 Transform(이동·회전)을 지정할 수 있습니다. Face를 직접 선택하면 부품 전체가 아닌 특정 면 단위로도 지정할 수 있습니다.',
    icon: Layers3,
  },
  {
    id: 'leak-preview',
    step: '03',
    label: 'Preview',
    guide:
      '광원 CAD Face만 선택하고 저정밀 Ray Tracing으로 전체 세트 외부의 빛 유출 위치를 탐색합니다. 3D 발광 표시에서 후보를 선택해 ROI와 정밀해석 Receiver를 자동으로 준비할 수 있습니다.',
    icon: Lightbulb,
  },
  {
    id: 'ray-tracing',
    step: '04',
    label: 'Ray Tracing',
    guide:
      '분석 범위(ROI)를 지정하고 Emitter(발광면)와 Receiver(수광면)를 CAD Surface 또는 Datum Plane으로 배치하고, Run Options(반사 횟수, 종료 조건, 저장할 Ray Path 수 등)를 설정한 뒤 시뮬레이션을 실행합니다.',
    icon: Play,
  },
  {
    id: 'result',
    step: '05',
    label: 'Result',
    guide:
      '완료된 Ray Trace 결과를 확인합니다. Receiver별 Hit 통계, Viewer에 표시되는 3D Ray Path, 그리고 Receiver를 지나는 단면으로 잘라 CAD와 Ray를 함께 보여주는 Ray Section View 이미지를 제공합니다.',
    icon: ScanSearch,
  },
]

function WorkflowSectionHeader({
  section,
  isActive,
  isExpanded,
}: {
  section: WorkflowSection
  isActive: boolean
  isExpanded: boolean
}) {
  const Icon = section.icon
  const accessibleLabel = section.step
    ? `Step ${section.step} ${section.label}`
    : section.label

  return (
    <AccordionPrimitive.Header
      className="relative my-1 min-w-0"
      data-workflow-section-header={section.id}
    >
      <AccordionPrimitive.Trigger
        className={cn(
          'peer absolute inset-0 z-0 min-w-0 rounded-lg border shadow-sm transition-all outline-none focus-visible:ring-2 focus-visible:ring-primary/45',
          isActive
            ? 'border-blue-300 bg-gradient-to-r from-blue-100 to-sky-50 shadow-blue-200/40 hover:from-blue-100 hover:to-sky-100 dark:border-blue-500/55 dark:from-blue-950/75 dark:to-sky-900/35 dark:shadow-blue-950/30 dark:hover:from-blue-900/75 dark:hover:to-sky-900/45'
            : 'border-slate-200 bg-gradient-to-r from-slate-50 to-white hover:border-blue-200 hover:from-blue-50 hover:to-white dark:border-slate-700 dark:from-slate-900/80 dark:to-slate-800/55 dark:hover:border-blue-700 dark:hover:from-blue-950/45 dark:hover:to-slate-800/65',
        )}
        aria-label={accessibleLabel}
        aria-current={isActive ? 'step' : undefined}
      >
        <span className="sr-only">{accessibleLabel}</span>
      </AccordionPrimitive.Trigger>

      <div className="pointer-events-none relative z-10 flex min-w-0 items-center gap-2 px-2.5 py-2.5">
        <span
          className={cn(
            'flex size-7 shrink-0 items-center justify-center rounded-md border',
            isActive
              ? 'border-blue-300 bg-blue-500/10 text-blue-700 dark:border-blue-500/55 dark:bg-blue-400/15 dark:text-sky-300'
              : 'border-slate-200 bg-white text-slate-500 dark:border-slate-600 dark:bg-slate-800/85 dark:text-slate-400',
          )}
          aria-hidden="true"
        >
          <Icon className="size-3.5" />
        </span>

        <span className="min-w-0 flex-1">
          {section.step ? (
            <span
              className={cn(
                'block text-sm font-medium tracking-wide',
                isActive
                  ? 'text-blue-700/75 dark:text-sky-300/85'
                  : 'text-slate-500 dark:text-slate-400',
              )}
              aria-hidden="true"
            >
              Step {section.step}
            </span>
          ) : null}
          <span
            className="flex min-w-0 items-center gap-1"
            data-workflow-section-title-row
          >
            <span
              className={cn(
                'min-w-0 truncate text-sm font-semibold leading-5',
                isActive
                  ? 'text-blue-950 dark:text-blue-50'
                  : 'text-slate-700 dark:text-slate-200',
              )}
              data-workflow-section-title
              aria-hidden="true"
            >
              {section.label}
            </span>
            <span
              className="pointer-events-auto inline-flex size-4 shrink-0 items-center justify-center"
              data-workflow-section-help={section.id}
            >
              <HelpTooltip
                label={`${section.label} 도움말`}
                triggerClassName="size-4"
                iconClassName="size-3"
              >
                {section.guide}
              </HelpTooltip>
            </span>
          </span>
        </span>

        <ChevronDown
          className={cn(
            'size-3.5 shrink-0 text-muted-foreground transition-transform duration-200',
            isExpanded && 'rotate-180',
          )}
          aria-hidden="true"
        />
      </div>
    </AccordionPrimitive.Header>
  )
}

export function WorkflowSidebar({
  activeSection,
  onActiveSectionChange,
  isWide,
  onToggleWidth,
  scene,
  cameraFrame,
  isSceneLoading = false,
  sceneErrorMessage,
  rayTraceJob,
  rayTraceResult,
  rayObjectEditRequest,
  autoConvergenceCancelToken = 0,
  batchRayTracingRunning = false,
  batchRayTracingProgress = 0,
  onOpenBatchRayTracing,
  onRunReceiverViewSweep,
  onOpenReceiverViewSweep,
  receiverViewSweepRunning,
  onRayObjectEditRequestHandled,
  onOpenRayTraceResult,
  onOpenReceiverViewReport,
  onOpenLtValidation,
  onEditMaterial,
  onEditTransform,
  onDeleteComponent,
}: WorkflowSidebarProps) {
  const [appliedSettingsTab, setAppliedSettingsTab] =
    useState<AppliedSettingsTab>('material')
  // Which step is visually expanded - starts in sync with `activeSection`,
  // but can be collapsed independently (e.g. the user closes it to scan the
  // rest of the workflow) without changing what's functionally "active"
  // elsewhere in the app. External navigation (a completed ray trace
  // jumping to Result, editing a ray object jumping to Ray tracing) should
  // still force it back open, so it re-syncs whenever `activeSection`
  // changes from the outside.
  const [expandedSection, setExpandedSection] = useState<
    WorkflowSectionId | ''
  >(activeSection)
  useEffect(() => {
    setExpandedSection(activeSection)
  }, [activeSection])
  const [previewDiagnosticsTarget, setPreviewDiagnosticsTarget] = useState<HTMLDivElement | null>(null)
  const roiScopes = useWorkspaceStore(workspaceSelectors.roiScopes)
  const actions = useWorkspaceStore(workspaceSelectors.actions)
  useEffect(() => {
    if (expandedSection !== 'ray-tracing') return
    return () => actions.setRoiBoxSelectionArmed(false)
  }, [actions, expandedSection])

  const candidateRevealRequest = useLeakPreviewStore((state) => state.candidateRevealRequest)
  useEffect(() => {
    if (candidateRevealRequest) {
      setExpandedSection('leak-preview')
      onActiveSectionChange('leak-preview')
    }
  }, [candidateRevealRequest, onActiveSectionChange])

  const sceneStatus = isSceneLoading
    ? 'Loading scene and component tree…'
    : sceneErrorMessage
      ? 'Scene load failed'
      : scene
        ? `${scene.metadata.component_count} components${
            scene.metadata.import_timings_sec?.scene_payload_total !==
            undefined
              ? ` · ${scene.metadata.import_timings_sec.scene_payload_total.toFixed(1)}s`
              : ''
          }`
        : undefined

  const renderPanel = (sectionId: WorkflowSectionId) => {
    if (sectionId === 'model-import') {
      return (
        <ModelImportCard
          scene={scene}
          geometryBusy={isSceneLoading || Boolean(sceneErrorMessage)}
          onAccessoryImported={() => onActiveSectionChange('model-import')}
          sceneStatus={sceneStatus}
          onImported={() => onActiveSectionChange('components')}
        />
      )
    }

    if (sectionId === 'leak-preview') {
      return (
        <LeakPreviewPanel
          scene={scene}
          diagnosticsTarget={previewDiagnosticsTarget}
          onOpenPrecision={() => {
            setExpandedSection('ray-tracing')
            onActiveSectionChange('ray-tracing')
          }}
        />
      )
    }

    if (sectionId === 'components') {
      return (
        <div className="space-y-2">
          <ActiveCadCaseLabel />
          <ComponentTreePanel
            scene={scene}
            isLoading={isSceneLoading}
            errorMessage={sceneErrorMessage}
            onEditMaterial={onEditMaterial}
            onEditTransform={onEditTransform}
            onDelete={onDeleteComponent}
          />
          <CollapsibleSection title="Applied Settings" defaultOpen={false}>
            <div
              className="mb-3 grid grid-cols-2 gap-1 rounded-lg border border-border bg-background/35 p-1"
              role="tablist"
              aria-label="Applied settings views"
            >
              <button
                type="button"
                role="tab"
                aria-selected={appliedSettingsTab === 'material'}
                className={cn(
                  'flex min-h-8 items-center justify-center gap-1.5 rounded-md px-2 text-sm font-medium transition-colors',
                  appliedSettingsTab === 'material'
                    ? 'bg-primary/15 text-primary'
                    : 'text-muted-foreground hover:bg-muted/40 hover:text-foreground',
                )}
                onClick={() => setAppliedSettingsTab('material')}
              >
                <Palette className="size-3.5" aria-hidden="true" />
                Material
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={appliedSettingsTab === 'transform'}
                className={cn(
                  'flex min-h-8 items-center justify-center gap-1.5 rounded-md px-2 text-sm font-medium transition-colors',
                  appliedSettingsTab === 'transform'
                    ? 'bg-primary/15 text-primary'
                    : 'text-muted-foreground hover:bg-muted/40 hover:text-foreground',
                )}
                onClick={() => setAppliedSettingsTab('transform')}
              >
                <Move3D className="size-3.5" aria-hidden="true" />
                Transform
              </button>
            </div>

            <div
              role="tabpanel"
              aria-label={
                appliedSettingsTab === 'material'
                  ? 'Material Assignments'
                  : 'Transform rules'
              }
            >
              {appliedSettingsTab === 'material' ? (
                <MaterialAssignmentPanel
                  scene={scene}
                  onEditMaterial={onEditMaterial}
                />
              ) : (
                <TransformRulePanel
                  scene={scene}
                  onEditTransform={onEditTransform}
                />
              )}
            </div>
          </CollapsibleSection>
        </div>
      )
    }

    if (sectionId === 'ray-tracing') {
      return (
        <div className="space-y-2">
          <CollapsibleSection
            title={`ROI · 활성 ${roiScopes.filter((scope) => scope.active).length}개`}
            defaultOpen={roiScopes.some((scope) => scope.active)}
            onOpenChange={(open) => { if (!open) actions.setRoiBoxSelectionArmed(false) }}
          >
            <RoiSelectionPanel scene={scene} />
          </CollapsibleSection>
          <RayTracingPanel
            scene={scene}
            cameraFrame={cameraFrame}
            editRequest={rayObjectEditRequest}
            autoConvergenceCancelToken={autoConvergenceCancelToken}
            batchRayTracingRunning={batchRayTracingRunning}
            batchRayTracingProgress={batchRayTracingProgress}
            onOpenBatchRayTracing={onOpenBatchRayTracing}
            onRunReceiverViewSweep={onRunReceiverViewSweep}
            onOpenReceiverViewSweep={onOpenReceiverViewSweep}
            receiverViewSweepRunning={receiverViewSweepRunning}
            onEditRequestHandled={onRayObjectEditRequestHandled}
            previewDiagnosticsRef={setPreviewDiagnosticsTarget}
          />
        </div>
      )
    }

    if (sectionId === 'result') {
      return (
        <ResultPanel
          job={rayTraceJob}
          result={rayTraceResult}
          onOpenAnalysis={onOpenRayTraceResult}
          onOpenReceiverViewReport={onOpenReceiverViewReport}
          onOpenLtValidation={onOpenLtValidation}
        />
      )
    }

    return null
  }

  return (
    <aside
      id="workflow-sidebar"
      className="relative w-full min-w-0 max-w-full overflow-x-clip border-b border-border bg-sidebar lg:min-h-0 lg:overflow-hidden lg:border-r lg:border-b-0"
      data-workflow-sidebar
    >
      <div
        className="min-w-0 overflow-x-clip outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary lg:h-full lg:overflow-x-hidden lg:overflow-y-auto lg:overscroll-contain"
        style={{ scrollbarGutter: 'stable' }}
        role="region"
        aria-label="Workflow menu"
        tabIndex={0}
      >
        <div className="workflow-sidebar-content w-full min-w-0 space-y-4 p-3">
          <section
            className="min-w-0"
            aria-labelledby="workflow-navigation-title"
          >
            <div className="mb-2 flex min-w-0 items-center justify-between gap-2 px-1">
              <div className="flex min-w-0 items-center gap-2">
                <Workflow
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <h2
                  id="workflow-navigation-title"
                  className="truncate text-sm font-semibold tracking-wide text-muted-foreground uppercase"
                >
                  Workflow
                </h2>
              </div>
              <button
                type="button"
                className="hidden size-8 shrink-0 items-center justify-center rounded-md border border-border bg-background text-muted-foreground shadow-sm transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none lg:inline-flex"
                aria-label={
                  isWide
                    ? '왼쪽 메뉴 기본 폭으로 보기'
                    : '왼쪽 메뉴 넓게 보기'
                }
                aria-pressed={isWide}
                title={
                  isWide
                    ? '왼쪽 메뉴를 기본 폭으로 되돌리기'
                    : '왼쪽 메뉴를 넓게 보기'
                }
                onClick={onToggleWidth}
              >
                {isWide ? (
                  <PanelLeftClose className="size-4" aria-hidden="true" />
                ) : (
                  <PanelLeftOpen className="size-4" aria-hidden="true" />
                )}
              </button>
            </div>
            <Accordion
              type="single"
              collapsible
              value={expandedSection}
              onValueChange={(value) => {
                const nextValue = value as WorkflowSectionId | ''
                setExpandedSection(nextValue)
                if (nextValue) onActiveSectionChange(nextValue)
              }}
              className="w-full min-w-0 rounded-lg border border-border bg-background/25 p-2.5"
              aria-label="Simulation workflow"
            >
              {workflowSections.map((section) => {
                const isActive = section.id === activeSection

                return (
                  <AccordionItem
                    key={section.id}
                    value={section.id}
                    className="min-w-0"
                  >
                    <WorkflowSectionHeader
                      section={section}
                      isActive={isActive}
                      isExpanded={expandedSection === section.id}
                    />
                    <AccordionContent
                      data-workflow-section-content={section.id}
                      forceMount={section.id === 'leak-preview' ? true : undefined}
                      hidden={section.id === 'leak-preview' && expandedSection !== 'leak-preview' ? true : undefined}
                      style={section.id === 'leak-preview' ? { overflow: 'clip' } : undefined}
                      className="mt-1.5 mb-2 min-w-0 rounded-lg border border-blue-300/80 bg-slate-200/70 px-2.5 pt-2.5 dark:border-blue-700/70 dark:bg-slate-900/85"
                    >
                      {(section.id !== 'leak-preview' || expandedSection === 'leak-preview' || expandedSection === 'ray-tracing') &&
                        renderPanel(section.id)}
                    </AccordionContent>
                  </AccordionItem>
                )
              })}
            </Accordion>
          </section>
        </div>
      </div>
    </aside>
  )
}

// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { RayTraceJob } from '@/api'
import { AppProviders } from '@/app/providers'
import { workspaceStore } from '@/stores'
import {
  createCompletedRayTraceJobFixture,
  createRayTraceResultFixture,
} from '@/test/raytrace-fixture'
import { createSceneFixture } from '@/test/scene-fixture'
import { createEmitterAim } from '@/features/raytracing/emitter-aim'
import * as excelExport from '@/lib/xlsx-export'

import { ResultPanel } from './result-panel'
import { RayTraceResultWindow } from './result-window'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  workspaceStore.getState().actions.resetWorkspace()
})

describe('Step 11 result UI', () => {
  it('uses a customized nit range below the former heatmap and profile limits', () => {
    const result = createRayTraceResultFixture()
    render(<RayTraceResultWindow open result={result} activeCaseId="case-1" onOpenChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Receiver' }))
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }))
    const minimum = screen.getByRole('spinbutton', { name: 'Custom luminance scale minimum' })
    const maximum = screen.getByRole('spinbutton', { name: 'Custom luminance scale maximum' })
    fireEvent.change(minimum, { target: { value: '0.0000000000002' } })
    fireEvent.change(maximum, { target: { value: '0.0000000000005' } })
    expect(maximum).toHaveProperty('valueAsNumber', 5e-13)
    expect(screen.getAllByText('5.000e-13 nit').length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Scale 2\.000e-13–\s*5\.000e-13 nit/)).toHaveLength(2)
  })

  it('hides a saved Receiver heatmap while its current Receiver is disabled', () => {
    const result = createRayTraceResultFixture()
    const props = { open: true, result, activeCaseId: 'case-1', onOpenChange: vi.fn() }
    const receiverId = result.receivers[0].receiver_id
    const view = render(<RayTraceResultWindow {...props} enabledReceiverIdsForCase={() => new Set([receiverId])} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Receiver' }))
    expect(screen.getByTestId(`${receiverId}-heatmap-frame`)).toBeTruthy()
    view.rerender(<RayTraceResultWindow {...props} enabledReceiverIdsForCase={() => new Set()} />)
    expect(screen.queryByTestId(`${receiverId}-heatmap-frame`)).toBeNull()
    view.rerender(<RayTraceResultWindow {...props} enabledReceiverIdsForCase={() => new Set([receiverId])} />)
    expect(screen.getByTestId(`${receiverId}-heatmap-frame`)).toBeTruthy()
  })
  it('marks a saved heatmap as requiring recalculation after resizing its Receiver', () => {
    const saved = createRayTraceResultFixture()
    const receiver = saved.receivers[0]
    const actions = workspaceStore.getState().actions
    actions.upsertReceiver(receiver)
    const props = { onOpenAnalysis: vi.fn() }
    const view = render(<ResultPanel {...props} result={saved} />)
    const warning = 'Receiver 크기 또는 격자 변경 · 재해석 필요'
    expect(screen.queryByText(warning)).toBeNull()
    const resized = { ...receiver, width_mm: receiver.width_mm * 2 }
    act(() => actions.upsertReceiver(resized))
    expect(screen.getByText(warning)).toBeTruthy()
    expect(saved.receivers[0].width_mm).toBe(receiver.width_mm)
    view.rerender(<ResultPanel {...props} result={{ ...saved, receivers: [resized] }} />)
    expect(screen.queryByText(warning)).toBeNull()
  })
  it('scales Receiver flux and nit locally for a completed relative roulette run', () => {
    const result = createRayTraceResultFixture()
    result.config.min_energy_basis = 'initial_ray_fraction'
    result.config.termination_mode = 'russian_roulette'
    result.metrics._termination_summary = { source_power_lumen: 1, stopped_early: false }
    result.metrics.receiver_001 = {
      ...(result.metrics.receiver_001 as Record<string, unknown>),
      total_flux_lumen: 0.125,
      peak_nit_est: 7.25,
      cone_peak_nit_est: 12.5,
    }
    render(<RayTraceResultWindow open result={result} onOpenChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Receiver' }))
    const input = screen.getByRole('spinbutton', { name: '적용 광원 총광속 (lm)' })
    fireEvent.change(input, { target: { value: '10' } })
    expect(screen.getByText('1.250 lm')).toBeTruthy()
    expect(screen.getByText('72.500')).toBeTruthy()
    expect(screen.getByText('125.000')).toBeTruthy()
    expect(result.receiver_grids[0].flux_lumen[0][0]).toBe(0.001)
    fireEvent.click(screen.getByRole('button', { name: '초기화' }))
    expect(screen.getByText('0.125 lm')).toBeTruthy()
  })

  it('disables source flux override for absolute roulette', () => {
    const result = createRayTraceResultFixture()
    result.config.termination_mode = 'russian_roulette'
    result.metrics._termination_summary = { source_power_lumen: 1, stopped_early: false }
    render(<RayTraceResultWindow open result={result} onOpenChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Receiver' }))
    const input = screen.getByRole('spinbutton', { name: '적용 광원 총광속 (lm)' }) as HTMLInputElement
    expect(input.disabled).toBe(true)
  })
  it('keeps termination diagnostics collapsed and distinguishes loss from receiver error', () => {
    const result = createRayTraceResultFixture()
    result.config.min_energy_basis = 'initial_ray_fraction'
    result.metrics._termination_summary = {
      energy_cutoff_upper_bound_lumen: 4e-6, unpropagated_surface_flux_lumen: 3.6e-6,
    }
    render(<RayTraceResultWindow open result={result} onOpenChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Multi-bounce' }))
    expect(screen.getByText('종료 정책 · 절단 광량').closest('details')?.open).toBe(false)
    expect(screen.getByText(/에너지 종료 광량 상한:/).textContent).toContain('4.0000e-6 lm')
    expect(screen.getByText(/반사 후 미전파 광량:/).textContent).toContain('3.6000e-6 lm')
    expect(screen.getByText(/Receiver 손실량이나 오차율과 같지 않습니다/)).not.toBeNull()
  })

  it('does not label a noisy peak as converged and warns about depth truncation', () => {
    const result = createRayTraceResultFixture()
    result.metrics.receiver_001 = {
      ...(result.metrics.receiver_001 as Record<string, unknown>),
      peak_error_estimate_percent: 20,
    }
    result.metrics._reflection_summary = { depth_limit_count: 12 }
    const view = render(<RayTraceResultWindow open result={result} onOpenChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Receiver' }))
    expect(screen.queryByText('MC target met')).toBeNull()
    expect(screen.getByText('Not converged')).not.toBeNull()
    expect(screen.getByText(/반사 상한으로 종료된 경로가/)).not.toBeNull()
    result.metrics.receiver_001 = {
      ...(result.metrics.receiver_001 as Record<string, unknown>),
      peak_error_estimate_percent: null,
    }
    view.rerender(<RayTraceResultWindow open result={{ ...result, run_id: 'legacy-result' }} onOpenChange={vi.fn()} />)
    expect(screen.getByText('Insufficient samples')).not.toBeNull()
    expect(screen.queryByText('MC target met')).toBeNull()
  })

  it('shows reflection truncation separately from energy termination', () => {
    const result = createRayTraceResultFixture()
    result.config.max_depth = 1000
    result.metrics._reflection_summary = {
      max_observed_depth: 300,
      depth_limit_count: 17,
      reflection_below_energy_count: 23,
    }
    render(
      <RayTraceResultWindow open result={result} onOpenChange={vi.fn()} />,
    )
    fireEvent.click(screen.getByRole('tab', { name: 'Multi-bounce' }))
    expect(screen.getByText('Reflection limit').parentElement?.textContent).toContain('1,000')
    expect(screen.getByText('Max observed depth').parentElement?.textContent).toContain('300')
    expect(screen.getByText('Depth-limit stops').parentElement?.textContent).toContain('17')
    expect(screen.getByText('Below-energy events').parentElement?.textContent).toContain('23')
  })

  it('separates the actual compute device from the acceleration structure', () => {
    const result = createRayTraceResultFixture()
    result.config.compute_backend = 'gpu_cuda'
    result.metrics._performance_summary = {
      ...(result.metrics._performance_summary as Record<string, unknown>),
      compute_backend: 'gpu_cuda',
      compute_execution_state: 'gpu_active',
      compute_execution_reason: null,
      intersection_provider: 'gpu_cuda',
      gpu_cuda_used: true,
      gpu_cuda_device_name: 'NVIDIA RTX Test',
      gpu_cuda_gpu_attempt_count: 3,
      gpu_cuda_gpu_success_count: 3,
    }

    const view = render(
      <RayTraceResultWindow
        open
        result={result}
        onOpenChange={vi.fn()}
      />,
    )

    expect(
      screen.getByLabelText('Compute execution status').textContent,
    ).toContain('Compute device · GPU 활성')
    const computeToggle = screen.getByRole('button', { name: 'Compute device · GPU 활성' })
    expect(computeToggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(computeToggle)
    expect(computeToggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('CUDA batches · 3/3')).not.toBeNull()
    const accelerationHelp = screen.getByRole('button', {
      name: 'Acceleration structure 설명',
    })
    expect(accelerationHelp.closest('p')?.textContent).toContain(
      'Acceleration structure',
    )
    expect(screen.queryByText('Intersection backend')).toBeNull()
    view.rerender(<RayTraceResultWindow open result={{ ...result, run_id: 'next-compute-result' }} onOpenChange={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Compute device · GPU 활성' }).getAttribute('aria-expanded')).toBe('false')
  })

  it('shows a formatted Receiver name instead of its internal ID', () => {
    const result = createRayTraceResultFixture()
    result.receivers[0].display_name = 'receiver_001'

    render(
      <RayTraceResultWindow
        open
        result={result}
        onOpenChange={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('tab', { name: 'Receiver' }))

    expect(screen.getByText('Receiver 1')).not.toBeNull()
    expect(screen.queryByText('receiver_001')).toBeNull()
  })

  it('orders Receiver result cards and heatmaps by receiver number', () => {
    const result = createRayTraceResultFixture()
    const receiverTwo = structuredClone(result.receivers[0])
    receiverTwo.receiver_id = 'receiver_002'
    receiverTwo.display_name = 'Receiver 2'
    const receiverOne = structuredClone(result.receivers[0])
    receiverOne.receiver_id = 'receiver_001'
    receiverOne.display_name = 'Receiver 1'
    result.receivers = [receiverTwo, receiverOne]
    result.receiver_grids = [
      { ...structuredClone(result.receiver_grids[0]), receiver_id: 'receiver_002' },
      { ...structuredClone(result.receiver_grids[0]), receiver_id: 'receiver_001' },
    ]
    result.metrics.receiver_002 = structuredClone(result.metrics.receiver_001)

    render(
      <RayTraceResultWindow
        open
        result={result}
        onOpenChange={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('tab', { name: 'Receiver' }))

    const first = screen.getByText('Receiver 1')
    const second = screen.getByText('Receiver 2')
    expect(
      first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0)
  })

  it('switches the detailed report with the header case selector', () => {
    const first = createRayTraceResultFixture()
    const second = {
      ...createRayTraceResultFixture(),
      run_id: 'run-second-case',
      runtime_sec: 2.5,
    }
    render(
      <RayTraceResultWindow
        open
        result={first}
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result: first },
          { caseId: 'case-2', name: 'CASE 02', cadName: 'b.step', result: second },
        ]}
        onOpenChange={vi.fn()}
      />,
    )

    const selector = screen.getByRole('combobox', {
      name: 'Report active case',
    })
    fireEvent.pointerDown(selector)
    fireEvent.change(selector, { target: { value: 'case-2' } })
    expect(screen.getByText(/run-second-case/)).not.toBeNull()
  })

  it('selects the active Case and refreshes Receiver heatmap dimensions after retracing', async () => {
    const first = createRayTraceResultFixture()
    first.receivers[0].width_mm = 5
    first.receivers[0].height_mm = 3
    const second = structuredClone(first)
    second.run_id = 'run-retraced-10x10'
    second.receivers[0].width_mm = 10
    second.receivers[0].height_mm = 10
    second.receiver_grids[0].bin_area_mm2 =
      100 /
      (second.receiver_grids[0].resolution[0] *
        second.receiver_grids[0].resolution[1])

    const { rerender } = render(
      <RayTraceResultWindow
        open
        result={first}
        activeCaseId="case-1"
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result: first },
          { caseId: 'case-2', name: 'CASE 02', cadName: 'b.step', result: second },
        ]}
        onOpenChange={vi.fn()}
      />,
    )

    rerender(
      <RayTraceResultWindow
        open
        result={second}
        activeCaseId="case-2"
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result: first },
          { caseId: 'case-2', name: 'CASE 02', cadName: 'b.step', result: second },
        ]}
        onOpenChange={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(
        (screen.getByRole('combobox', {
          name: 'Report active case',
        }) as HTMLSelectElement).value,
      ).toBe('case-2')
    })
    fireEvent.click(screen.getByRole('tab', { name: 'Receiver' }))
    const frame = screen.getByTestId('receiver_001-heatmap-frame')
    expect(frame.getAttribute('data-width-mm')).toBe('10')
    expect(frame.getAttribute('data-height-mm')).toBe('10')
    expect(frame.style.aspectRatio).toBe('10 / 10')
  })

  it('does not retain an invalidated active Case heatmap', () => {
    const result = createRayTraceResultFixture()
    const { rerender } = render(
      <RayTraceResultWindow
        open
        result={result}
        activeCaseId="case-1"
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result },
        ]}
        onOpenChange={vi.fn()}
      />,
    )

    rerender(
      <RayTraceResultWindow
        open
        result={null}
        activeCaseId="case-1"
        reportCases={[]}
        onOpenChange={vi.fn()}
      />,
    )

    expect(
      screen.queryByRole('dialog', {
        name: 'Ray Tracing Analysis Result',
      }),
    ).toBeNull()
  })

  it('lets the user choose the comparison baseline case', () => {
    const first = createRayTraceResultFixture()
    const second = {
      ...createRayTraceResultFixture(),
      run_id: 'run-second-baseline',
    }
    render(
      <RayTraceResultWindow
        open
        result={first}
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result: first },
          { caseId: 'case-2', name: 'CASE 02', cadName: 'b.step', result: second },
        ]}
        onOpenChange={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))
    const firstBaseline = screen.getByRole('radio', {
      name: 'Set CASE 01 as baseline',
    })
    const secondBaseline = screen.getByRole('radio', {
      name: 'Set CASE 02 as baseline',
    })
    expect(firstBaseline).toHaveProperty('checked', true)
    fireEvent.click(secondBaseline)
    expect(secondBaseline).toHaveProperty('checked', true)
    expect(firstBaseline).toHaveProperty('checked', false)
  })

  it('compares results for the selected Receiver area', () => {
    const result = createRayTraceResultFixture()
    const receiverTwo = {
      ...structuredClone(result.receivers[0]),
      receiver_id: 'receiver_002',
      display_name: 'Right corner',
    }
    result.receivers.push(receiverTwo)
    result.receiver_grids.push({
      receiver_id: receiverTwo.receiver_id,
      resolution: [2, 2],
      bin_area_mm2: 1,
      flux_lumen: [[0.005, 0.005], [0.005, 0.005]],
      hit_count: 7,
    })
    result.metrics.receiver_002 = {
      peak_nit_est: 6,
      mean_nit_est: 5,
      total_flux_lumen: 0.02,
      hit_count: 7,
    }
    render(
      <RayTraceResultWindow
        open
        result={result}
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result },
        ]}
        onOpenChange={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Compare Receiver' }), {
      target: { value: 'name:right corner' },
    })
    expect(screen.getAllByText('0.0%')).toHaveLength(3)
    expect(screen.queryByText('0.020 lm')).toBeNull()
    expect(screen.queryByText('6.000')).toBeNull()
  })

  it('matches Receivers by visible name before checking their geometry', () => {
    const baseline = createRayTraceResultFixture()
    baseline.receivers[0].display_name = 'Front Receiver'
    const sideReceiver = {
      ...structuredClone(baseline.receivers[0]),
      receiver_id: 'receiver_002',
      display_name: 'Side Receiver',
      center: [25, 0, 0] as [number, number, number],
      width_mm: 12,
    }
    baseline.receivers.push(sideReceiver)
    baseline.metrics[sideReceiver.receiver_id] = structuredClone(
      baseline.metrics[baseline.receivers[0].receiver_id],
    )
    const comparison = structuredClone(baseline)
    comparison.run_id = 'run-reordered-receivers'
    comparison.receivers = [
      comparison.receivers[1],
      comparison.receivers[0],
    ]

    render(
      <RayTraceResultWindow
        open
        result={baseline}
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result: baseline },
          { caseId: 'case-2', name: 'CASE 02', cadName: 'b.step', result: comparison },
        ]}
        onOpenChange={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Compare Receiver' }), {
      target: { value: 'name:front receiver' },
    })
    expect(screen.getAllByText('50.0')).toHaveLength(2)
  })

  it('keeps geometry validation after matching Receivers by name', () => {
    const baseline = createRayTraceResultFixture()
    baseline.receivers[0].display_name = 'Front Receiver'
    const comparison = structuredClone(baseline)
    comparison.run_id = 'run-different-receiver-geometry'
    comparison.receivers[0].width_mm += 1

    render(
      <RayTraceResultWindow
        open
        result={baseline}
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result: baseline },
          { caseId: 'case-2', name: 'CASE 02', cadName: 'b.step', result: comparison },
        ]}
        onOpenChange={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Compare Receiver' }), {
      target: { value: 'name:front receiver' },
    })
    expect(screen.getAllByText('50.0')).toHaveLength(1)
  })

  it('does not score Aim-only and ordinary emission as the same optical conditions', () => {
    const baseline = createRayTraceResultFixture()
    const comparison = structuredClone(baseline)
    comparison.run_id = 'run-aim-enabled'
    comparison.emitters[0].aim = { ...createEmitterAim([0, 0, 30]), enabled: true }
    render(
      <RayTraceResultWindow
        open result={baseline}
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result: baseline },
          { caseId: 'case-2', name: 'CASE 02', cadName: 'b.step', result: comparison },
        ]}
        onOpenChange={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))
    expect(screen.getAllByText('50.0')).toHaveLength(1)
  })

  it.each(['sphere_upper_deg', 'sphere_lower_deg', 'sphere_alpha_deg', 'sphere_beta_deg'] as const)('excludes changed Aim Sphere %s from like-for-like scoring', (field) => {
    const baseline = createRayTraceResultFixture()
    baseline.emitters[0].aim = { ...createEmitterAim([0, 0, 30]), enabled: true, mode: 'sphere', distribution: 'uniform_solid_angle' }
    const comparison = structuredClone(baseline)
    comparison.run_id = 'run-sphere-changed'
    comparison.emitters[0].aim![field] = 45
    render(<RayTraceResultWindow open result={baseline} onOpenChange={vi.fn()} reportCases={[
      { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result: baseline },
      { caseId: 'case-2', name: 'CASE 02', cadName: 'b.step', result: comparison },
    ]} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))
    expect(screen.getAllByText('50.0')).toHaveLength(1)
  })

  it.each([
    ['area', 'distribution'], ['area', 'gaussian_sigma_deg'],
    ['sphere', 'distribution'], ['sphere', 'gaussian_sigma_deg'],
  ] as const)('excludes changed %s Aim %s from like-for-like scoring', (mode, field) => {
    const baseline = createRayTraceResultFixture()
    baseline.emitters[0].aim = { ...createEmitterAim([0, 0, 30]), enabled: true, mode, distribution: 'gaussian' }
    const comparison = structuredClone(baseline)
    comparison.run_id = 'run-angular-aim-changed'
    if (field === 'distribution') comparison.emitters[0].aim!.distribution = 'lambertian'
    else comparison.emitters[0].aim!.gaussian_sigma_deg = 25
    render(<RayTraceResultWindow open result={baseline} onOpenChange={vi.fn()} reportCases={[
      { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result: baseline },
      { caseId: 'case-2', name: 'CASE 02', cadName: 'b.step', result: comparison },
    ]} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))
    expect(screen.getAllByText('50.0')).toHaveLength(1)
  })

  it('does not score reports produced by different Receiver flux contracts', () => {
    const baseline = createRayTraceResultFixture()
    const comparison = structuredClone(baseline)
    comparison.run_id = 'run-geometric-receiver-flux'
    comparison.metrics._performance_summary = {
      ...(comparison.metrics._performance_summary as Record<string, unknown>),
      receiver_flux_contract: 'geometric_incident_flux_v2',
    }

    render(
      <RayTraceResultWindow
        open
        result={baseline}
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result: baseline },
          { caseId: 'case-2', name: 'CASE 02', cadName: 'b.step', result: comparison },
        ]}
        onOpenChange={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))
    expect(screen.getAllByText('50.0')).toHaveLength(1)
  })

  it('allows relative scoring across different BSDF tables, wavelengths and transport models', () => {
    const baseline = createRayTraceResultFixture()
    baseline.metrics._performance_summary = {
      ...(baseline.metrics._performance_summary as Record<string, unknown>),
      bsdf_transport: [{ asset_id: 'bsdf-a', contract: 'model-a', wavelength_nm: 465 }],
    }
    const comparison = structuredClone(baseline)
    comparison.run_id = 'run-different-bsdf'
    comparison.metrics._performance_summary = {
      ...(comparison.metrics._performance_summary as Record<string, unknown>),
      bsdf_transport: [{ asset_id: 'bsdf-b', contract: 'model-b', wavelength_nm: 630 }],
    }

    render(
      <RayTraceResultWindow
        open
        result={baseline}
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result: baseline },
          { caseId: 'case-2', name: 'CASE 02', cadName: 'b.step', result: comparison },
        ]}
        onOpenChange={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))
    expect(screen.getAllByText('50.0')).toHaveLength(2)
    expect(screen.getAllByText('일치')).toHaveLength(2)
  })

  it('deletes one Receiver result from the current report Case', async () => {
    const result = createRayTraceResultFixture()
    result.receivers[0].display_name = 'Front Receiver'
    const sideReceiver = {
      ...structuredClone(result.receivers[0]),
      receiver_id: 'receiver_002',
      display_name: 'Side Receiver',
    }
    result.receivers.push(sideReceiver)
    result.metrics[sideReceiver.receiver_id] = structuredClone(
      result.metrics[result.receivers[0].receiver_id],
    )
    const original = structuredClone(result)
    const clone = vi.spyOn(globalThis, 'structuredClone')
    const onDeleteCaseReceiverResult = vi.fn()

    render(
      <RayTraceResultWindow
        open
        result={result}
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result },
        ]}
        onDeleteCaseReceiverResult={onDeleteCaseReceiverResult}
        onOpenChange={vi.fn()}
      />,
    )
    // Importing reports must not copy their potentially large path arrays.
    expect(clone.mock.calls.some(([value]) => value === result)).toBe(false)
    clone.mockRestore()

    fireEvent.click(screen.getByRole('tab', { name: 'Receiver' }))
    const deleteButton = await screen.findByRole('button', {
      name: 'Delete Side Receiver result from current case',
    })
    fireEvent.click(deleteButton)
    expect(onDeleteCaseReceiverResult).toHaveBeenCalledWith(
      'case-1',
      sideReceiver.receiver_id,
    )
    await waitFor(() => {
      expect(
        screen.queryByRole('button', {
          name: 'Delete Side Receiver result from current case',
        }),
      ).toBeNull()
    })
    expect(result).toEqual(original)
  })

  it('uses the automatically synchronized CAD result as a comparison case', () => {
    const result = createRayTraceResultFixture()
    const onCaseMetadataChange = vi.fn()
    render(
      <RayTraceResultWindow
        open
        result={result}
        reportCases={[
          {
            caseId: 'case-1',
            name: 'Baseline structure',
            cadName: 'structure-a.step',
            note: 'Original chassis',
            result,
          },
        ]}
        onCaseMetadataChange={onCaseMetadataChange}
        onOpenChange={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))
    const caseNameInput = screen.getByDisplayValue('Baseline structure')
    expect(caseNameInput).not.toBeNull()
    expect(screen.getByText('structure-a.step')).not.toBeNull()
    expect(screen.getByDisplayValue('Original chassis')).not.toBeNull()
    const compareCheckbox = screen.getByRole('checkbox', {
      name: 'Compare Baseline structure',
    })
    expect(compareCheckbox).toHaveProperty('checked', true)
    expect(screen.getByText('50.0')).not.toBeNull()
    expect(screen.getAllByText('0.0%')).toHaveLength(3)
    expect(screen.queryByText('4.000 mm²')).toBeNull()
    expect(screen.getByText('0.011 lm')).not.toBeNull()
    fireEvent.click(compareCheckbox)
    expect(compareCheckbox).toHaveProperty('checked', false)
    expect(screen.getByText('Baseline 미선택')).not.toBeNull()
    expect(screen.getByText('0.011 lm')).not.toBeNull()
    expect(
      screen.getByRole('dialog', { name: 'Ray Tracing Analysis Result' }),
    ).not.toBeNull()
    fireEvent.change(caseNameInput, {
      target: { value: 'Updated baseline' },
    })
    expect(screen.getByDisplayValue('Updated baseline')).not.toBeNull()
    expect(onCaseMetadataChange).toHaveBeenCalled()
    expect(screen.getByText('빛샘 개선 점수')).not.toBeNull()
    expect(screen.getByText('광영역(@5%) 변화')).not.toBeNull()
  })

  it('shows Baseline-relative percentages and distinguishes equal values from small changes', () => {
    const baseline = createRayTraceResultFixture()
    const improved = structuredClone(baseline)
    improved.run_id = 'run-improved'
    const improvedMetrics = improved.metrics.receiver_001 as Record<
      string,
      unknown
    >
    improved.metrics.receiver_001 = {
      ...improvedMetrics,
      peak_nit_est: 10,
      total_flux_lumen: 0.0055,
    }
    improved.receiver_grids[0].flux_lumen = [
      [0, 0],
      [0.003, 0],
    ]
    const slightlyChanged = structuredClone(baseline)
    slightlyChanged.run_id = 'run-slight-change'
    slightlyChanged.metrics.receiver_001 = {
      ...(slightlyChanged.metrics.receiver_001 as Record<string, unknown>),
      total_flux_lumen: 0.010999,
    }
    const shiftedPattern = structuredClone(baseline)
    shiftedPattern.run_id = 'run-shifted-pattern'
    shiftedPattern.receiver_grids[0].flux_lumen.reverse()
    expect(shiftedPattern.receiver_grids[0].flux_lumen).not.toEqual(
      baseline.receiver_grids[0].flux_lumen,
    )

    render(
      <RayTraceResultWindow
        open
        result={baseline}
        reportCases={[
          { caseId: 'case-1', name: 'Baseline', cadName: 'a.step', result: baseline },
          { caseId: 'case-2', name: 'Improved', cadName: 'b.step', result: improved },
          { caseId: 'case-3', name: 'Small change', cadName: 'c.step', result: slightlyChanged },
          { caseId: 'case-4', name: 'Shifted pattern', cadName: 'd.step', result: shiftedPattern },
        ]}
        onOpenChange={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))

    expect(screen.getByText('20.0% 감소')).not.toBeNull()
    expect(screen.getByText('50.0% 감소')).not.toBeNull()
    expect(screen.getByText('75.0% 감소')).not.toBeNull()
    expect(screen.getByText('<0.05% 감소')).not.toBeNull()
    const shiftedRow = screen.getByDisplayValue('Shifted pattern').closest('tr')!
    expect(shiftedRow.textContent?.match(/0\.0%/g)).toHaveLength(3)
    expect(screen.queryByText('0.0055 lm')).toBeNull()
    expect(screen.queryByText('10.000')).toBeNull()
    expect(screen.queryByText('1.000 mm²')).toBeNull()
  })

  it('opens a save-location picker when saving a comparison report', async () => {
    const result = createRayTraceResultFixture()
    const write = vi.fn().mockResolvedValue(undefined)
    const close = vi.fn().mockResolvedValue(undefined)
    const showSaveFilePicker = vi.fn(function (this: unknown) {
      expect(this).toBe(window)
      return Promise.resolve({
        createWritable: vi.fn().mockResolvedValue({ write, close }),
      })
    })
    vi.stubGlobal('showSaveFilePicker', showSaveFilePicker)

    render(
      <RayTraceResultWindow
        open
        result={result}
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result },
        ]}
        onOpenChange={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save report' }))

    await waitFor(() => expect(showSaveFilePicker).toHaveBeenCalledOnce())
    expect(showSaveFilePicker).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedName: expect.stringMatching(
          /^ray-analysis-\d{4}-\d{2}-\d{2}\.bitsam-report$/,
        ),
      }),
    )
    expect(write).toHaveBeenCalledWith(expect.any(Blob))
    expect(close).toHaveBeenCalledOnce()
  })

  it.each([
    ['initial_ray_fraction', 'ratio'],
    ['absolute_lumen', 'lm/Ray'],
    [undefined, 'lm/Ray'],
  ] as const)('exports Excel with correct termination units for %s', async (basis, unit) => {
    const workbookExport = vi.spyOn(excelExport, 'createExcelWorkbook')
    const canvasContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      new Proxy({}, { get: () => vi.fn(), set: () => true }) as CanvasRenderingContext2D,
    )
    const canvasImage = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,iVBORw0KGgo=')
    const result = createRayTraceResultFixture()
    result.config.min_energy_basis = basis
    const write = vi.fn().mockResolvedValue(undefined)
    const close = vi.fn().mockResolvedValue(undefined)
    const showSaveFilePicker = vi.fn(() => {
      expect(workbookExport).not.toHaveBeenCalled()
      expect(canvasImage).not.toHaveBeenCalled()
      return Promise.resolve({
        createWritable: vi.fn().mockResolvedValue({ write, close }),
      })
    })
    vi.stubGlobal('showSaveFilePicker', showSaveFilePicker)

    render(
      <RayTraceResultWindow
        open
        result={result}
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result },
        ]}
        onOpenChange={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))
    fireEvent.click(screen.getByRole('button', { name: 'Export Excel' }))

    await waitFor(() => expect(showSaveFilePicker).toHaveBeenCalledOnce())
    expect(showSaveFilePicker).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedName: expect.stringMatching(
          /^ray-analysis-\d{4}-\d{2}-\d{2}\.xlsx$/,
        ),
        types: [expect.objectContaining({
          accept: {
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
          },
        })],
      }),
    )
    expect(write).toHaveBeenCalledWith(expect.any(Blob))
    const workbook = write.mock.calls[0][0] as Blob
    expect(workbook.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    const condition = workbookExport.mock.calls[0][0]
      .flatMap((sheet) => sheet.rows)
      .find((row) => row[2] === 'Ray Tracing' && row[4] === 'min_energy')
    expect(condition?.slice(4)).toEqual(['min_energy', result.config.min_energy, unit])
    expect(close).toHaveBeenCalledOnce()
    workbookExport.mockRestore()
    canvasContext.mockRestore()
    canvasImage.mockRestore()
  })

  it('does not build or download Excel when the save dialog is cancelled', async () => {
    const workbookExport = vi.spyOn(excelExport, 'createExcelWorkbook')
    const picker = vi.fn().mockRejectedValue(new DOMException('Cancelled', 'AbortError'))
    vi.stubGlobal('showSaveFilePicker', picker)
    const result = createRayTraceResultFixture()
    render(<RayTraceResultWindow open result={result}
      reportCases={[{ caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result }]}
      onOpenChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))
    fireEvent.click(screen.getByRole('button', { name: 'Export Excel' }))
    await waitFor(() => expect(picker).toHaveBeenCalledOnce())
    expect(workbookExport).not.toHaveBeenCalled()
    workbookExport.mockRestore()
  })

  it('downloads the report when the native save picker fails', async () => {
    const result = createRayTraceResultFixture()
    const pickerError = new DOMException('Blocked by policy', 'NotAllowedError')
    vi.stubGlobal(
      'showSaveFilePicker',
      vi.fn().mockRejectedValue(pickerError),
    )
    const createObjectURL = vi.fn().mockReturnValue('blob:analysis-report')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL })
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined)
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => undefined)

    render(
      <RayTraceResultWindow
        open
        result={result}
        reportCases={[
          { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result },
        ]}
        onOpenChange={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Compare cases' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save report' }))

    await waitFor(() => expect(anchorClick).toHaveBeenCalledOnce())
    expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob))
    expect(alert).toHaveBeenCalledWith(
      expect.stringContaining('다운로드 폴더에 저장했습니다'),
    )
  })

  it('opens the analysis window at the expanded default size', () => {
    vi.stubGlobal('innerWidth', 1200)
    vi.stubGlobal('innerHeight', 1000)

    render(
      <div className="relative h-[1000px] w-[1200px]">
        <RayTraceResultWindow
          open
          result={createRayTraceResultFixture()}
          onOpenChange={vi.fn()}
        />
      </div>,
    )

    const dialog = screen.getByRole('dialog', {
      name: 'Ray Tracing Analysis Result',
    })
    expect(dialog.style.width).toBe('1120px')
    expect(dialog.style.height).toBe('880px')
  })

  it('maximizes, restores, and exposes Windows-style resize edges', () => {
    vi.stubGlobal('innerWidth', 1200)
    vi.stubGlobal('innerHeight', 1000)

    render(
      <RayTraceResultWindow
        open
        result={createRayTraceResultFixture()}
        onOpenChange={vi.fn()}
      />,
    )

    const dialog = screen.getByRole('dialog', {
      name: 'Ray Tracing Analysis Result',
    })
    expect(
      dialog.querySelectorAll('[data-result-resize-edge]'),
    ).toHaveLength(8)

    const maximizeButton = screen.getByRole('button', {
      name: 'Maximize result window',
    })
    const maximizeIcon = maximizeButton.querySelector('svg')
    expect(maximizeIcon).not.toBeNull()
    fireEvent.pointerDown(maximizeIcon!, { clientX: 1100, clientY: 72 })
    fireEvent.pointerMove(window, { clientX: 800, clientY: 300 })
    fireEvent.pointerUp(window)
    expect(dialog.style.left).toBe('24px')
    expect(dialog.style.top).toBe('58px')

    fireEvent.click(maximizeButton)
    expect(dialog.getAttribute('data-window-state')).toBe('maximized')
    expect(dialog.style.left).toBe('0px')
    expect(dialog.style.top).toBe('0px')
    expect(dialog.style.width).toBe('1200px')
    expect(dialog.style.height).toBe('1000px')
    expect(
      dialog.querySelectorAll('[data-result-resize-edge]'),
    ).toHaveLength(0)

    fireEvent.click(
      screen.getByRole('button', { name: 'Restore result window' }),
    )
    expect(dialog.getAttribute('data-window-state')).toBe('windowed')
    expect(dialog.style.left).toBe('24px')
    expect(dialog.style.top).toBe('58px')
    expect(dialog.style.width).toBe('1120px')
    expect(dialog.style.height).toBe('880px')

    const titlebar = screen.getByTestId('result-window-titlebar')
    fireEvent.doubleClick(titlebar)
    expect(dialog.getAttribute('data-window-state')).toBe('maximized')
    fireEvent.doubleClick(titlebar)
    expect(dialog.getAttribute('data-window-state')).toBe('windowed')
  })

  it('resizes from either side and keeps the window inside the viewport', () => {
    vi.stubGlobal('innerWidth', 1200)
    vi.stubGlobal('innerHeight', 1000)

    render(
      <RayTraceResultWindow
        open
        result={createRayTraceResultFixture()}
        onOpenChange={vi.fn()}
      />,
    )

    const dialog = screen.getByRole('dialog', {
      name: 'Ray Tracing Analysis Result',
    })
    const eastHandle = dialog.querySelector<HTMLElement>(
      '[data-result-resize-edge="e"]',
    )
    expect(eastHandle).not.toBeNull()
    fireEvent.pointerDown(eastHandle!, { clientX: 1100, clientY: 400 })
    fireEvent.pointerMove(window, { clientX: 980, clientY: 400 })
    fireEvent.pointerUp(window)
    expect(dialog.style.width).toBe('1000px')

    const westHandle = dialog.querySelector<HTMLElement>(
      '[data-result-resize-edge="w"]',
    )
    fireEvent.pointerDown(westHandle!, { clientX: 24, clientY: 400 })
    fireEvent.pointerMove(window, { clientX: 124, clientY: 400 })
    fireEvent.pointerUp(window)
    expect(dialog.style.left).toBe('124px')
    expect(dialog.style.width).toBe('900px')
  })

  it('clamps the complete result window when the viewport is smaller', () => {
    vi.stubGlobal('innerWidth', 1000)
    vi.stubGlobal('innerHeight', 700)

    render(
      <RayTraceResultWindow
        open
        result={createRayTraceResultFixture()}
        onOpenChange={vi.fn()}
      />,
    )

    const dialog = screen.getByRole('dialog', {
      name: 'Ray Tracing Analysis Result',
    })
    const left = Number.parseFloat(dialog.style.left)
    const top = Number.parseFloat(dialog.style.top)
    const width = Number.parseFloat(dialog.style.width)
    const height = Number.parseFloat(dialog.style.height)
    expect(left + width).toBeLessThanOrEqual(992)
    expect(top + height).toBeLessThanOrEqual(692)
  })

  it('tracks viewport changes and cancels a stale resize operation', () => {
    vi.stubGlobal('innerWidth', 1200)
    vi.stubGlobal('innerHeight', 1000)

    render(
      <RayTraceResultWindow
        open
        result={createRayTraceResultFixture()}
        onOpenChange={vi.fn()}
      />,
    )

    const dialog = screen.getByRole('dialog', {
      name: 'Ray Tracing Analysis Result',
    })
    const eastHandle = dialog.querySelector<HTMLElement>(
      '[data-result-resize-edge="e"]',
    )
    fireEvent.pointerDown(eastHandle!, { clientX: 1144, clientY: 400 })

    vi.stubGlobal('innerWidth', 900)
    vi.stubGlobal('innerHeight', 600)
    fireEvent(window, new Event('resize'))
    expect(dialog.style.left).toBe('8px')
    expect(dialog.style.top).toBe('8px')
    expect(dialog.style.width).toBe('884px')
    expect(dialog.style.height).toBe('584px')

    fireEvent.pointerMove(window, { clientX: 800, clientY: 400 })
    fireEvent.pointerUp(window)
    expect(dialog.style.left).toBe('8px')
    expect(dialog.style.width).toBe('884px')

    fireEvent.click(
      screen.getByRole('button', { name: 'Maximize result window' }),
    )
    vi.stubGlobal('innerWidth', 1024)
    vi.stubGlobal('innerHeight', 768)
    fireEvent(window, new Event('resize'))
    expect(dialog.style.left).toBe('0px')
    expect(dialog.style.top).toBe('0px')
    expect(dialog.style.width).toBe('1024px')
    expect(dialog.style.height).toBe('768px')
  })

  it('shows result KPIs and applies ray path presets', () => {
    const onOpenAnalysis = vi.fn()
    render(
      <AppProviders>
        <ResultPanel
          job={createCompletedRayTraceJobFixture()}
          onOpenAnalysis={onOpenAnalysis}
        />
      </AppProviders>,
    )

    expect(screen.getByText('12.000%')).not.toBeNull()
    expect(screen.getByText('2/2')).not.toBeNull()
    expect(
      Object.values(workspaceStore.getState().rayPathDisplayFilters),
    ).toEqual([true, true, false, false, false, false, false])
    fireEvent.click(screen.getByRole('button', { name: 'All off' }))
    expect(screen.getByText('0/2')).not.toBeNull()
    expect(
      Object.values(workspaceStore.getState().rayPathDisplayFilters),
    ).toEqual([false, false, false, false, false, false, false])

    fireEvent.click(
      screen.getByRole('button', { name: '분석 결과 보기' }),
    )
    expect(onOpenAnalysis).toHaveBeenCalledOnce()
  })

  it('projects an existing Receiver Heatmap in 3D without retracing', () => {
    render(
      <AppProviders>
        <ResultPanel
          result={createRayTraceResultFixture()}
          onOpenAnalysis={vi.fn()}
        />
      </AppProviders>,
    )

    fireEvent.click(
      screen.getByRole('button', { name: '3D Heatmap Physical' }),
    )
    expect(workspaceStore.getState().receiverHeatmap3dMode).toBe('physical')

    fireEvent.click(
      screen.getByRole('button', { name: '3D Heatmap scale compare' }),
    )
    expect(workspaceStore.getState().receiverHeatmap3dScaleMode).toBe('compare')

    fireEvent.change(screen.getByRole('slider', { name: '3D Heatmap opacity' }), {
      target: { value: '65' },
    })
    expect(workspaceStore.getState().receiverHeatmap3dOpacity).toBe(0.65)

    fireEvent.click(
      screen.getByRole('button', { name: '3D Heatmap smooth' }),
    )
    expect(workspaceStore.getState().receiverHeatmap3dInterpolation).toBe('smooth')

    fireEvent.click(
      screen.getByRole('button', { name: '3D Heatmap basis View Cone' }),
    )
    expect(workspaceStore.getState().receiverHeatmap3dBasis).toBe('cone')

    fireEvent.click(
      screen.getByRole('button', { name: '3D Heatmap color Mono' }),
    )
    expect(workspaceStore.getState().receiverHeatmap3dColorMode).toBe('mono')
  })

  it('reopens restored results and toggles stored rays without a live job', () => {
    const onOpenAnalysis = vi.fn()
    render(
      <AppProviders>
        <ResultPanel
          result={createRayTraceResultFixture()}
          onOpenAnalysis={onOpenAnalysis}
        />
      </AppProviders>,
    )

    expect(screen.getByText('saved result')).not.toBeNull()
    expect(screen.getByText('12.000%')).not.toBeNull()
    expect(screen.getByText('2/2')).not.toBeNull()
    expect(screen.getAllByRole('checkbox').every((input) => !(input as HTMLInputElement).disabled)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'All off' }))
    expect(screen.getByText('0/2')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'All on' }))
    expect(screen.getByText('2/2')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '분석 결과 보기' }))
    expect(onOpenAnalysis).toHaveBeenCalledOnce()
  })

  it.each(['running', 'failed'] as const)(
    'keeps prior result actions available while the current job is %s',
    (status) => {
      const completed = createCompletedRayTraceJobFixture()
      const job: RayTraceJob = status === 'running'
        ? { ...completed, status, phase: 'tracing', progress: 0.25, phase_detail: 'Tracing current rays' }
        : { ...completed, status, phase: 'failed', error: 'Current trace failed' }
      const onOpenAnalysis = vi.fn()
      render(
        <AppProviders>
          <ResultPanel
            job={job}
            result={createRayTraceResultFixture()}
            onOpenAnalysis={onOpenAnalysis}
          />
        </AppProviders>,
      )

      expect(screen.getByText(status === 'running' ? 'Tracing current rays' : 'Current trace failed')).not.toBeNull()
      expect(screen.getByText('이전 해석 결과를 표시합니다.')).not.toBeNull()
      expect(screen.getByText('12.000%')).not.toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'All off' }))
      expect(screen.getByText('0/2')).not.toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '분석 결과 보기' }))
      expect(onOpenAnalysis).toHaveBeenCalledOnce()
    },
  )

  it('does not expose result actions when the displayed case has no result', () => {
    const view = render(
      <AppProviders>
        <ResultPanel onOpenAnalysis={vi.fn()} />
      </AppProviders>,
    )
    expect(screen.queryByRole('button', { name: '분석 결과 보기' })).toBeNull()
    expect(screen.getAllByRole('checkbox').every((input) => (input as HTMLInputElement).disabled)).toBe(true)
    expect((screen.getByRole('button', { name: 'All on' }) as HTMLButtonElement).disabled).toBe(true)

    view.rerender(
      <AppProviders>
        <ResultPanel
          job={createCompletedRayTraceJobFixture()}
          result={null}
          onOpenAnalysis={vi.fn()}
        />
      </AppProviders>,
    )
    expect(screen.queryByRole('button', { name: '분석 결과 보기' })).toBeNull()
    expect(screen.getByText('0/0')).not.toBeNull()
    expect((screen.getByRole('button', { name: 'All off' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('handles a completed job with a missing result safely', () => {
    const job = {
      ...createCompletedRayTraceJobFixture(),
      result: undefined,
    } as unknown as RayTraceJob
    render(
      <AppProviders>
        <ResultPanel job={job} onOpenAnalysis={vi.fn()} />
      </AppProviders>,
    )
    expect(screen.queryByRole('button', { name: '분석 결과 보기' })).toBeNull()
    expect(screen.getByText('0/0')).not.toBeNull()
  })

  it('opens the movable analysis window and switches result tabs', () => {
    const onOpenChange = vi.fn()
    render(
      <div className="relative h-[700px] w-[1000px]">
        <RayTraceResultWindow
          open
          result={createRayTraceResultFixture()}
          onOpenChange={onOpenChange}
        />
      </div>,
    )

    expect(
      screen.getByRole('dialog', {
        name: 'Ray Tracing Analysis Result',
      }),
    ).not.toBeNull()
    expect(screen.getByText('12.000%')).not.toBeNull()

    fireEvent.click(
      screen.getByRole('tab', { name: /Surface optical/ }),
    )
    expect(screen.getByText('0.003 lm')).not.toBeNull()

    fireEvent.click(
      screen.getByRole('button', { name: 'Close result window' }),
    )
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('renders receiver heatmaps with physical ratio and centered axes', () => {
    const result = createRayTraceResultFixture()
    result.receivers[0].width_mm = 40
    result.receivers[0].height_mm = 20
    result.receivers[0].acceptance_angle_deg = 30
    const comparisonResult = structuredClone(result)
    comparisonResult.run_id = 'run-comparison-scale'
    comparisonResult.metrics.receiver_001 = {
      ...(comparisonResult.metrics.receiver_001 as Record<string, unknown>),
      peak_nit_est: 25,
    }
    const createImageData = vi.fn(
      (width: number, height: number) =>
        ({
          data: new Uint8ClampedArray(width * height * 4),
          height,
          width,
        }) as ImageData,
    )
    const putImageData = vi.fn()
    const onOpenChange = vi.fn()
    const contextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({
        createImageData,
        putImageData,
      } as unknown as CanvasRenderingContext2D)

    render(
      <div className="relative h-[700px] w-[1000px]">
        <RayTraceResultWindow
          open
          result={result}
          scene={createSceneFixture()}
          componentNameOverrides={{ 1: 'Renamed chassis' }}
          reportCases={[
            { caseId: 'case-1', name: 'CASE 01', cadName: 'a.step', result },
            { caseId: 'case-2', name: 'CASE 02', cadName: 'b.step', result: comparisonResult },
          ]}
          onOpenChange={onOpenChange}
        />
      </div>,
    )
    fireEvent.click(screen.getByRole('tab', { name: 'Receiver' }))

    expect(screen.getByText('광영역 @1%')).not.toBeNull()
    expect(screen.getByText('광영역 @5%')).not.toBeNull()
    expect(screen.getByText('광영역 @10%')).not.toBeNull()
    expect(
      screen.getByRole('button', { name: 'Receiver 광영역 5% 설명' }),
    ).not.toBeNull()

    const autoScaleButton = screen.getByRole('button', { name: 'Auto' })
    expect(autoScaleButton.getAttribute('aria-pressed')).toBe('true')
    const scale = screen.getByTestId('receiver_001-luminance-scale')
    expect(scale.getAttribute('data-scale-mode')).toBe('auto')
    expect(Number(scale.getAttribute('data-scale-max-nit'))).toBeCloseTo(12.5)
    const drawCountBeforeCone = putImageData.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'View Cone' }))
    expect(scale.getAttribute('data-luminance-basis')).toBe('cone')
    expect(Number(scale.getAttribute('data-scale-max-nit'))).toBeCloseTo(12.5)
    expect(putImageData.mock.calls.length).toBeGreaterThan(drawCountBeforeCone)
    fireEvent.click(screen.getByRole('button', { name: 'Existing' }))
    expect(scale.getAttribute('data-luminance-basis')).toBe('surface')
    expect(Number(scale.getAttribute('data-scale-max-nit'))).toBeCloseTo(12.5)
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }))
    expect(scale.getAttribute('data-scale-mode')).toBe('compare')
    expect(Number(scale.getAttribute('data-scale-max-nit'))).toBeCloseTo(25)
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }))
    fireEvent.change(
      screen.getByRole('spinbutton', { name: 'Custom luminance scale minimum' }),
      { target: { value: '1' } },
    )
    fireEvent.change(
      screen.getByRole('spinbutton', { name: 'Custom luminance scale maximum' }),
      { target: { value: '20' } },
    )
    expect(scale.getAttribute('data-scale-mode')).toBe('customize')
    expect(scale.getAttribute('data-scale-min-nit')).toBe('1')
    expect(scale.getAttribute('data-scale-max-nit')).toBe('20')

    const frame = screen.getByTestId('receiver_001-heatmap-frame')
    expect(frame.style.aspectRatio).toBe('40 / 20')
    expect(frame.getAttribute('data-display-scale')).toBe('1.000')
    const displayResizeHandle = screen.getByRole('button', {
      name: 'Resize Heatmap display',
    })
    fireEvent.pointerDown(displayResizeHandle, {
      clientX: 400,
      clientY: 200,
      pointerId: 7,
    })
    fireEvent.pointerMove(displayResizeHandle, {
      clientX: 537,
      clientY: 200,
      pointerId: 7,
    })
    fireEvent.pointerUp(displayResizeHandle, {
      clientX: 537,
      clientY: 200,
      pointerId: 7,
    })
    expect(Number(frame.getAttribute('data-display-scale'))).toBeGreaterThan(1)
    expect(
      screen.getByTestId('receiver_001-display-scale').textContent,
    ).not.toBe('Size 100%')
    const sizeBoundary = screen.getByTestId(
      'receiver_001-heatmap-size-boundary',
    )
    Object.defineProperty(sizeBoundary, 'clientWidth', {
      configurable: true,
      value: 2000,
    })
    fireEvent(window, new Event('resize'))
    expect(
      Number(sizeBoundary.getAttribute('data-maximum-display-scale')),
    ).toBeGreaterThan(1.8)
    fireEvent.pointerDown(displayResizeHandle, {
      clientX: 400,
      clientY: 200,
      pointerId: 8,
    })
    fireEvent.pointerMove(displayResizeHandle, {
      clientX: 2400,
      clientY: 200,
      pointerId: 8,
    })
    fireEvent.pointerUp(displayResizeHandle, {
      clientX: 2400,
      clientY: 200,
      pointerId: 8,
    })
    expect(Number(frame.getAttribute('data-display-scale'))).toBeGreaterThan(1.8)
    expect(Number(frame.getAttribute('data-display-scale'))).toBeLessThanOrEqual(
      Number(sizeBoundary.getAttribute('data-maximum-display-scale')),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Reset size' }))
    expect(frame.getAttribute('data-display-scale')).toBe('1.000')
    const viewport = screen.getByTestId(
      'receiver_001-heatmap-viewport',
    )
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
      bottom: 200,
      height: 200,
      left: 0,
      right: 400,
      top: 0,
      width: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    const xAxis = screen.getByTestId('receiver_001-x-axis')
    const yAxis = screen.getByTestId('receiver_001-y-axis')
    const yProfileFrame = screen.getByTestId(
      'receiver_001-y-profile-frame',
    )
    expect(xAxis.querySelector('[data-axis-tick="0"]')).not.toBeNull()
    expect(yAxis.querySelector('[data-axis-tick="0"]')).not.toBeNull()
    expect(yProfileFrame.firstElementChild?.className).toContain(
      'absolute inset-0',
    )
    const xProfileCard = document.querySelector<HTMLElement>(
      '[data-profile-axis="X"]',
    )
    const yProfileCard = document.querySelector<HTMLElement>(
      '[data-profile-axis="Y"]',
    )
    const yProfileSummary = document.querySelector<HTMLElement>(
      '[data-profile-summary="Y"]',
    )
    expect(xProfileCard?.textContent).toContain('Y =')
    expect(yProfileCard?.textContent).toContain('X =')
    expect(yProfileSummary?.className).toContain('text-[10px]')
    expect(yProfileSummary?.textContent).toContain('Peak')
    expect(yProfileSummary?.textContent).toContain('Scale')
    expect(screen.getByText('X (mm)')).not.toBeNull()
    expect(screen.getByText('Y (mm)')).not.toBeNull()
    expect(screen.getByText('Error Estimate')).not.toBeNull()
    expect(screen.getByText('2.75%')).not.toBeNull()
    expect(screen.getByText('Peak Error (1σ)')).not.toBeNull()
    expect(screen.getByText('MC target met')).not.toBeNull()
    expect(
      screen.getByRole('img', { name: 'X-axis luminance profile' }),
    ).not.toBeNull()
    expect(
      screen.getByRole('img', { name: 'Y-axis luminance profile' }),
    ).not.toBeNull()
    expect(createImageData).toHaveBeenCalledWith(2, 2)
    const drawCountBeforeMono = putImageData.mock.calls.length
    expect(drawCountBeforeMono).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: 'Mono' }))
    expect(screen.getByRole('button', { name: 'Mono' }).getAttribute('aria-pressed')).toBe('true')
    expect(putImageData).toHaveBeenCalledTimes(drawCountBeforeMono + 1)

    const xProfile = screen.getByRole('img', {
      name: 'X-axis luminance profile',
    })
    vi.spyOn(xProfile, 'getBoundingClientRect').mockReturnValue({
      bottom: 80,
      height: 80,
      left: 0,
      right: 400,
      top: 0,
      width: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    fireEvent.pointerMove(xProfile, { clientX: 200, clientY: 20 })
    expect(screen.getAllByRole('tooltip').some((item) => item.textContent?.includes('nit'))).toBe(true)
    fireEvent.pointerLeave(xProfile)

    fireEvent.wheel(viewport, {
      clientX: 300,
      clientY: 50,
      deltaY: -300,
    })
    expect(
      screen.getByTestId('receiver_001-zoom').textContent,
    ).not.toBe('1.00×')
    const tooltip = screen.getByRole('tooltip')
    expect(frame.contains(tooltip)).toBe(true)
    expect(viewport.contains(tooltip)).toBe(false)
    expect(tooltip.textContent).toContain('10 mm')
    fireEvent.pointerDown(viewport, {
      clientX: 20,
      clientY: 180,
      pointerId: 1,
    })
    expect(xProfileCard?.textContent).toContain('mm')
    expect(xProfileCard?.textContent).toContain('nit')
    fireEvent.click(screen.getByRole('button', { name: 'Error map' }))
    expect(screen.getByRole('button', { name: 'Error map' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Analyze area' }))
    fireEvent.pointerDown(viewport, { clientX: 100, clientY: 50, pointerId: 2 })
    fireEvent.pointerMove(viewport, { clientX: 300, clientY: 150, pointerId: 2 })
    fireEvent.pointerUp(viewport, { clientX: 300, clientY: 150, pointerId: 2 })
    expect(screen.getByText('Selected-area ray contribution')).not.toBeNull()
    expect(screen.getByRole('slider', {
      name: 'Contribution 3D highlight ray count',
    })).not.toBeNull()
    expect(screen.getByRole('button', { name: '3D 강조 Ray 수 설명' })).not.toBeNull()
    expect(screen.queryByText('저장된 분석 경로의 통계는 유지하고, 3D Viewer의 주황색 강조 개수만 변경합니다.')).toBeNull()
    expect(screen.getAllByText('Renamed chassis').length).toBeGreaterThan(0)
    expect(screen.getAllByText(/% coverage/).length).toBeGreaterThan(0)
    expect(screen.getByTestId('receiver_001-analysis-region')).not.toBeNull()
    expect(tooltip.textContent).toContain('Incident flux')
    expect(tooltip.textContent).toContain('Pixel error')
    fireEvent.click(screen.getByRole('button', {
      name: 'Highlight paths through Renamed chassis',
    }))
    expect(workspaceStore.getState().highlightedRayPathSelection).toEqual({
      runId: result.run_id,
      pathIndices: [1],
      label: 'Component · Renamed chassis',
    })
    fireEvent.click(screen.getByRole('button', { name: /Direct to Receiver/ }))
    expect(workspaceStore.getState().highlightedRayPathSelection).toEqual({
      runId: result.run_id,
      pathIndices: [0],
      label: 'Direct to Receiver',
    })
    expect(screen.getByText(/Stored Path Browser/)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', {
      name: 'Highlight Stored Path 1',
    }))
    expect(workspaceStore.getState().highlightedRayPathSelection).toEqual({
      runId: result.run_id,
      pathIndices: [0],
      label: 'Stored Path #1',
    })
    fireEvent.click(screen.getByRole('button', {
      name: '선택 경로 숨기기',
    }))
    expect(workspaceStore.getState().highlightedRayPathSelection).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Direct to Receiver/ }))
    expect(workspaceStore.getState().highlightedRayPathSelection).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Profile' }))
    expect(workspaceStore.getState().highlightedRayPathSelection).toBeNull()
    expect(screen.queryByText('Selected-area ray contribution')).toBeNull()
    expect(onOpenChange).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Reset view' }))
    expect(screen.getByTestId('receiver_001-zoom').textContent).toBe(
      '1.00×',
    )

    contextSpy.mockRestore()
  })
})

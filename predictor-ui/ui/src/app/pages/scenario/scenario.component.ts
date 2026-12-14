import { ChangeDetectorRef, Component, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { FormControl, FormGroup } from '@angular/forms';
import { Router } from '@angular/router';
import { Subscription } from 'rxjs';
import { ElectronService } from 'src/app/services/electron/electron.service';
import { MobilityRun } from 'src/app/shared/MobilityRun';
import { Stopwatch } from 'src/app/shared/Stopwatch';
import { PredictorModel } from '../../shared/PredictorModel';
import { Parameter } from '../../shared/Parameter';
import { Prediction } from '../../shared/Prediction';
import { ChartBounds, displayBounds } from '../../shared/prediction-display';
import {
  BATCH_SIZES,
  SMOOTHING_POLYNOMIAL_DEGREES,
  SMOOTHING_WINDOW_SIZES
} from 'src/app/shared/settings';
import { ModalService } from 'src/app/services/modal-service/modal.service';
import { SimulationViewModalComponent } from 'src/app/components/simulation-view-modal/simulation-view-modal.component';
import { MobilityLauncherComponent } from '../../components/mobility-launcher/mobility-launcher.component';

@Component({
  selector: 'app-scenario',
  templateUrl: './scenario.component.html',
  styleUrls: ['./scenario.component.scss']
})
export class ScenarioComponent implements OnInit, OnDestroy {
  batchSizes: number[] = BATCH_SIZES;
  smoothingWindowSizes: number[] = SMOOTHING_WINDOW_SIZES;
  smoothingPolynomialDegrees: number[] = SMOOTHING_POLYNOMIAL_DEGREES;

  predictors: PredictorModel[] = [];
  hyperparameters: Parameter[] = [];
  options: Parameter[] = [];

  form = new FormGroup({});
  formChartFilters = new FormGroup({
    original: new FormControl(true),
    preprocessedBeginning: new FormControl(false),
    commonY: new FormControl(true),
    predictionTest: new FormControl(true),
    predictionFuture: new FormControl(true)
  });
  stopWatch = new Stopwatch();

  mobilityRun?: MobilityRun;
  openingMobility = false;
  resultLoadingText = '';
  private resultProgressSubscription?: Subscription;
  mobilityControlsOpen = false;
  mobilityJobActive = false;
  @ViewChild(MobilityLauncherComponent) mobilityLauncher?:MobilityLauncherComponent;
  private jobSubscription?: Subscription;
  private mobilitySubscription?: Subscription;
  private errorSubscription?: Subscription;
  statusText = '-';
  currentPredictionIndex = -1;
  predictionIndexMoved = false;
  simulationStarted = false;
  predictions: Map<number, Prediction[]> = new Map();
  chartBounds = new Map<string, ChartBounds>();

  get runInfo() { return this.predictions.get(this.currentPredictionIndex)?.[0]?.run_info; }

  private refreshBounds(): void {
    this.chartBounds = displayBounds(this.predictions.get(this.currentPredictionIndex) ?? []);
  }

  private predictionNumbers: number[] = [];
  private currentRunId: string | null = null;
  private dataSubscription?: Subscription;
  private statusTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private router: Router,
    private electron: ElectronService,
    private changeDetectorRef: ChangeDetectorRef,
    private modalService: ModalService
  ) {}

  ngOnInit(): void {
    if (this.electron.hasApi()) {
      this.resultProgressSubscription = this.electron.mobilityResultProgress$?.subscribe(state => {
        this.resultLoadingText = state.active ? (state.stage ?? 'Opening saved results') +
          (state.total ? ` · ${state.current} / ${state.total}` : '') : '';
        if (state.error) this.statusText = 'Could not open saved results: ' + state.error;
        this.changeDetectorRef.detectChanges();
      });
      this.mobilitySubscription = this.electron.mobilityUpdates$?.subscribe(run => {
        this.mobilityRun = run;
        // Validated results replace the progress view once the job has completed.
        if(!this.mobilityJobActive) this.mobilityControlsOpen = false;
        this.statusText = 'Mobility run complete · ' + (run.learning ? 'model lifecycle replay · ' : 'baseline replay · ') + run.label;
        this.changeDetectorRef.detectChanges();
      });
      this.errorSubscription = this.electron.errorUpdates$?.subscribe(error => {
        this.statusText = error;
        this.changeDetectorRef.detectChanges();
      });
      this.dataSubscription = this.electron.dataUpdates$.subscribe(
        data => this.updatePredictions(data)
      );
      this.jobSubscription = this.electron.mobilityJobUpdates$.subscribe(state => {
        this.mobilityJobActive = state.active;
        if(state.stage==='COMPLETE' && this.mobilityRun) this.mobilityControlsOpen=false;
        if (state.active && state.stage !== 'LOADING') this.mobilityControlsOpen = true;
        if (state.active) this.statusText = 'Mobility · ' + state.stage.toLowerCase();
      });
      this.electron.getMobilityJob().then(snapshot => {
        this.mobilityJobActive = snapshot.state.active;
        if (snapshot.configure || snapshot.state.active) this.mobilityControlsOpen = true;
      }).catch(error => this.statusText = String(error));
    }
  }

  ngOnDestroy(): void {
    this.dataSubscription?.unsubscribe();
    this.mobilitySubscription?.unsubscribe();
    this.errorSubscription?.unsubscribe();
    this.jobSubscription?.unsubscribe();
    this.resultProgressSubscription?.unsubscribe();
    if (this.statusTimer !== undefined) {
      clearTimeout(this.statusTimer);
    }
  }

  async openMobilityResults(): Promise<void> {
    if (this.openingMobility || this.mobilityJobActive) return;
    this.openingMobility = true;
    try { await this.electron.openMobilityRun(); }
    catch (error) { this.statusText = 'Could not open mobility results: ' + String(error); }
    finally { this.openingMobility = false; this.changeDetectorRef.detectChanges(); }
  }

  configureMobility():void {
    if(this.mobilityJobActive || this.resultLoadingText || this.openingMobility) return;
    this.mobilityLauncher?.configureNewRun();this.mobilityControlsOpen=true;
  }

  private updatePredictions(data: Map<string, Prediction[]>): void {
    const selectedNumber = this.predictionNumbers[this.currentPredictionIndex];
    const grouped = new Map<number, Map<string, Prediction>>();
    let incomingRunId: string | null = null;

    for (const predictionList of data.values()) {
      for (const prediction of predictionList) {
        incomingRunId ??= prediction.run_info?.id ?? null;

        const number = prediction.prediction_number;
        if (!grouped.has(number)) {
          grouped.set(number, new Map());
        }

        const key = JSON.stringify([
          prediction.feature_name,
          prediction.predictor_settings.predictor_name
        ]);
        grouped.get(number)!.set(key, prediction);
      }
    }

    const runChanged = incomingRunId !== this.currentRunId;
    this.currentRunId = incomingRunId;

    this.predictionNumbers = Array.from(grouped.keys()).sort((a, b) => a - b);
    const refreshed = new Map<number, Prediction[]>();

    this.predictionNumbers.forEach((number, index) => {
      const rows = Array.from(grouped.get(number)!.values());
      rows.sort((a, b) =>
        a.feature_name.localeCompare(b.feature_name) ||
        (a.predictor_settings.predictor_name ?? '').localeCompare(
          b.predictor_settings.predictor_name ?? ''
        )
      );
      refreshed.set(index, rows);
    });

    this.predictions = refreshed;

    if (runChanged || refreshed.size === 0) {
      this.predictionIndexMoved = false;
    }

    if (!this.predictionIndexMoved) {
      this.currentPredictionIndex = refreshed.size - 1;
    } else {
      const retainedIndex = this.predictionNumbers.indexOf(selectedNumber);
      this.currentPredictionIndex = retainedIndex >= 0
        ? retainedIndex
        : Math.min(
            Math.max(this.currentPredictionIndex, 0),
            refreshed.size - 1
          );
    }

    this.refreshBounds();
    this.changeDetectorRef.detectChanges();
  }

  onViewSimulation(): void {
    if (this.predictions.size === 0) {
      return;
    }
    this.modalService.create(SimulationViewModalComponent, {
      title: 'Simulation view',
      predictions: this.getGrouppedPredictions(),
      chartFilters: this.formChartFilters.value
    });
  }

  getGrouppedPredictions(): Map<string, Prediction[]> {
    const result = new Map<string, Prediction[]>();

    this.predictions.forEach(rows => {
      rows.forEach(prediction => {
        const key = prediction.feature_name
          + prediction.predictor_settings.predictor_name;

        if (!result.has(key)) {
          result.set(key, []);
        }
        result.get(key)!.push(prediction);
      });
    });

    result.forEach(rows =>
      rows.sort((a, b) => a.prediction_number - b.prediction_number)
    );
    return result;
  }

  setStatusText(text: string): void {
    if (this.statusTimer !== undefined) {
      clearTimeout(this.statusTimer);
    }
    this.statusText = text;
    this.statusTimer = setTimeout(() => {
      this.statusText = '-';
    }, 2000);
  }

  async onBack(): Promise<void> {
    await this.router.navigate(['scenarios']);
  }

  onNextPrediction(): void {
    if (this.currentPredictionIndex < this.predictions.size - 1) {
      this.currentPredictionIndex++;
      this.predictionIndexMoved = true;
      this.refreshBounds();
    }
  }

  onPrevPrediction(): void {
    if (this.currentPredictionIndex > 0) {
      this.currentPredictionIndex--;
      this.predictionIndexMoved = true;
      this.refreshBounds();
    }
  }

  onCurrentPrediction(): void {
    this.currentPredictionIndex = this.predictions.size - 1;
    this.predictionIndexMoved = false;
    this.refreshBounds();
  }
}

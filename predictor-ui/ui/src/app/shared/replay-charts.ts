import {BarController, BarElement, CategoryScale, Chart, Colors, Legend, LinearScale,
  LineController, LineElement, PointElement, Title, Tooltip} from 'chart.js';
import annotationPlugin from 'chartjs-plugin-annotation';

// Results use line charts and categorical error bars.
Chart.register(LineController, BarController, LineElement, PointElement, BarElement, CategoryScale,
  LinearScale, Colors, Legend, Title, Tooltip, annotationPlugin);
export default Chart;

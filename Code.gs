/**
 * TrendPredict AI - Google Apps Script backend
 *
 * This backend is designed to be used with index.html through HtmlService.
 * It stores the uploaded source CSV in Google Drive and computes:
 * - dataset validation and preprocessing
 * - monthly technology trend summaries
 * - a naive baseline vs. linear regression evaluation
 * - future estimates for a selected category
 *
 * Expected CSV columns:
 *   Date, Category, Demand Index
 * Optional numeric column:
 *   Volume / Mentions
 *
 * No Advanced Drive API is required. It uses the built-in DriveApp service.
 */

const TP_CONFIG = {
  APP_NAME: 'TrendPredict AI',
  DATA_FOLDER: 'TrendPredict AI Datasets',
  MAX_CSV_BYTES: 5 * 1024 * 1024,
  PREVIEW_ROWS: 8,
  MIN_MONTHS_FOR_FORECAST: 5
};

/** Web app entry point. */
function doGet() {
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle(TP_CONFIG.APP_NAME)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/** Run once from the Apps Script editor to create the Drive folder and authorize access. */
function setupTrendPredict() {
  const folder = getOrCreateDataFolder_();
  return 'TrendPredict AI setup complete. Drive folder: ' + folder.getName();
}

/**
 * Uploads a CSV dataset to the TrendPredict AI Drive folder.
 * Called from the browser using google.script.run.
 */
function uploadDataset(fileName, csvText) {
  try {
    if (!fileName || !/\.csv$/i.test(String(fileName))) {
      throw new Error('Please select a CSV file.');
    }
    if (typeof csvText !== 'string' || !csvText.trim()) {
      throw new Error('The selected CSV file is empty.');
    }
    if (Utilities.newBlob(csvText).getBytes().length > TP_CONFIG.MAX_CSV_BYTES) {
      throw new Error('The CSV file is larger than 5 MB. Please use a smaller dataset.');
    }

    // Validate the structure before storing the file.
    const parsed = parseCsv_(csvText);
    const mapped = mapCsvRows_(parsed);
    if (!mapped.records.length) {
      throw new Error('No usable data rows were found. Check the CSV content and column names.');
    }

    const safeName = String(fileName).replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
    const file = getOrCreateDataFolder_().createFile(
      Utilities.newBlob(csvText, 'text/csv', safeName)
    );

    const summary = buildDatasetSummary_(mapped.records, safeName);
    return {
      success: true,
      fileId: file.getId(),
      summary: summary,
      preview: makeRawPreview_(mapped.records)
    };
  } catch (err) {
    return { success: false, message: err.message || String(err) };
  }
}

/** Runs data-quality checks and returns a cleaned-data preview. */
function cleanDataset(fileId) {
  try {
    const raw = readDataset_(fileId);
    const result = cleanRecords_(raw.records);
    const monthly = aggregateMonthly_(result.records);

    return {
      success: true,
      stats: result.stats,
      cleanedRows: result.records.length,
      monthlyRows: monthly.length,
      preview: makeCleanPreview_(result.records),
      monthlyPreview: monthly.slice(0, TP_CONFIG.PREVIEW_ROWS).map(formatPoint_)
    };
  } catch (err) {
    return { success: false, message: err.message || String(err) };
  }
}

/** Analyses historical monthly trends for every technology category. */
function analyzeTrends(fileId) {
  try {
    const raw = readDataset_(fileId);
    const cleaned = cleanRecords_(raw.records);
    const monthly = aggregateMonthly_(cleaned.records);
    if (!monthly.length) throw new Error('There are no valid monthly records to analyse.');

    const grouped = groupByCategory_(monthly);
    const categories = Object.keys(grouped).sort();
    const trends = categories.map(function(category) {
      const points = grouped[category];
      const first = points[0].value;
      const last = points[points.length - 1].value;
      const change = first === 0 ? 0 : ((last - first) / Math.abs(first)) * 100;
      let direction = 'Stable';
      if (change > 3) direction = 'Increasing';
      if (change < -3) direction = 'Decreasing';

      return {
        category: category,
        direction: direction,
        percentChange: round1_(change),
        observations: points.length,
        firstValue: round2_(first),
        latestValue: round2_(last)
      };
    });

    const series = {};
    categories.forEach(function(category) {
      series[category] = grouped[category].map(formatPoint_);
    });

    return {
      success: true,
      categories: categories,
      trends: trends,
      series: series,
      monthlyRecordCount: monthly.length,
      note: 'Trend direction is calculated from the first and latest monthly averages in the uploaded dataset.'
    };
  } catch (err) {
    return { success: false, message: err.message || String(err) };
  }
}

/**
 * Evaluates a last-value naive baseline against a linear-regression trend model
 * using a chronological holdout (last 20% of observations), then forecasts
 * the requested number of future months using the lower-RMSE model.
 */
function runForecast(fileId, category, horizon) {
  try {
    const monthsAhead = Number(horizon);
    if ([3, 6, 12].indexOf(monthsAhead) === -1) {
      throw new Error('Choose a forecast period of 3, 6 or 12 months.');
    }

    const raw = readDataset_(fileId);
    const cleaned = cleanRecords_(raw.records);
    const monthly = aggregateMonthly_(cleaned.records);
    const grouped = groupByCategory_(monthly);
    const selected = String(category || '').trim();

    if (!grouped[selected]) throw new Error('The selected technology category was not found.');
    const points = grouped[selected];
    if (points.length < TP_CONFIG.MIN_MONTHS_FOR_FORECAST) {
      throw new Error(
        'This category has only ' + points.length +
        ' monthly observations. At least ' + TP_CONFIG.MIN_MONTHS_FOR_FORECAST +
        ' months are needed for a chronological model evaluation.'
      );
    }

    const values = points.map(function(p) { return Number(p.value); });
    const testCount = Math.max(1, Math.ceil(values.length * 0.2));
    const trainCount = values.length - testCount;
    if (trainCount < 3) throw new Error('Not enough training observations after the time-aware split.');

    const train = values.slice(0, trainCount);
    const actual = values.slice(trainCount);
    const regression = fitLinearRegression_(train);
    const baselinePredictions = actual.map(function() { return train[train.length - 1]; });
    const regressionPredictions = actual.map(function(_, i) {
      return regression.intercept + regression.slope * (trainCount + i);
    });

    const baselineMetrics = calculateMetrics_(actual, baselinePredictions);
    const regressionMetrics = calculateMetrics_(actual, regressionPredictions);
    const selectedModel = regressionMetrics.rmse < baselineMetrics.rmse
      ? 'Linear Regression'
      : 'Naive Baseline';

    // Refit the selected approach on the full available series.
    const fullRegression = fitLinearRegression_(values);
    const lastPoint = points[points.length - 1];
    const forecast = [];
    for (let i = 1; i <= monthsAhead; i++) {
      let predicted = selectedModel === 'Linear Regression'
        ? fullRegression.intercept + fullRegression.slope * (values.length - 1 + i)
        : values[values.length - 1];

      // Demand/popularity indices should not be negative.
      predicted = Math.max(0, predicted);
      forecast.push({
        date: addMonths_(lastPoint.month, i),
        value: round2_(predicted)
      });
    }

    return {
      success: true,
      category: selected,
      horizon: monthsAhead,
      selectedModel: selectedModel,
      baseline: baselineMetrics,
      regression: regressionMetrics,
      testObservations: actual.length,
      trainObservations: train.length,
      historical: points.map(formatPoint_),
      holdout: actual.map(function(v, i) {
        return {
          date: points[trainCount + i].month,
          actual: round2_(v),
          baselinePredicted: round2_(baselinePredictions[i]),
          regressionPredicted: round2_(regressionPredictions[i])
        };
      }),
      forecast: forecast,
      methodNote: 'Chronological holdout: the latest 20% of monthly observations are used for evaluation. The model with lower RMSE is refitted on the full series for forecasting.',
      limitation: 'Forecasts are estimates based on the historical pattern in this dataset. They do not guarantee real-world technology demand.'
    };
  } catch (err) {
    return { success: false, message: err.message || String(err) };
  }
}

/** Returns source file metadata and basic dataset information. */
function getDatasetInfo(fileId) {
  try {
    const raw = readDataset_(fileId);
    const cleaned = cleanRecords_(raw.records);
    return {
      success: true,
      fileName: raw.fileName,
      summary: buildDatasetSummary_(raw.records, raw.fileName),
      cleanedCount: cleaned.records.length,
      stats: cleaned.stats
    };
  } catch (err) {
    return { success: false, message: err.message || String(err) };
  }
}

/* --------------------------- DATA / DRIVE HELPERS --------------------------- */

function getOrCreateDataFolder_() {
  const folders = DriveApp.getFoldersByName(TP_CONFIG.DATA_FOLDER);
  return folders.hasNext() ? folders.next() : DriveApp.createFolder(TP_CONFIG.DATA_FOLDER);
}

function readDataset_(fileId) {
  if (!fileId) throw new Error('Upload a CSV dataset first.');

  const file = DriveApp.getFileById(String(fileId));
  const parentFolder = getOrCreateDataFolder_();
  const parents = file.getParents();
  let belongsToAppFolder = false;

  while (parents.hasNext()) {
    if (parents.next().getId() === parentFolder.getId()) {
      belongsToAppFolder = true;
      break;
    }
  }
  if (!belongsToAppFolder) {
    throw new Error('This dataset is not stored in the TrendPredict AI dataset folder. Please upload it again.');
  }

  const csvText = file.getBlob().getDataAsString('UTF-8');
  const parsed = parseCsv_(csvText);
  const mapped = mapCsvRows_(parsed);

  return {
    fileName: file.getName(),
    records: mapped.records,
    headers: mapped.headers
  };
}

/** CSV parser supporting quoted fields and commas inside quoted text. */
function parseCsv_(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    const next = text.charAt(i + 1);

    if (ch === '"') {
      if (inQuotes && next === '"') {
        field += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      row.push(field);
      field = '';
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && next === '\n') i++;
      row.push(field);
      if (row.some(function(v) { return String(v).trim() !== ''; })) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  row.push(field);
  if (row.some(function(v) { return String(v).trim() !== ''; })) rows.push(row);
  return rows;
}

function mapCsvRows_(rows) {
  if (!rows || rows.length < 2) throw new Error('The CSV must contain a header row and at least one data row.');

  const headers = rows[0].map(function(h) { return normalizeHeader_(h); });
  const dateIndex = findHeader_(headers, ['date', 'timestamp', 'month', 'period', 'time']);
  const categoryIndex = findHeader_(headers, ['category', 'technology', 'technologycategory', 'skill', 'domain']);
  const demandIndex = findHeader_(headers, [
    'demandindex', 'demand', 'popularityindex', 'popularity',
    'mentions', 'volume', 'count', 'frequency', 'value', 'searchvolume'
  ]);
  const volumeIndex = findHeader_(headers, ['volume', 'mentions', 'count', 'frequency']);

  if (dateIndex < 0 || categoryIndex < 0 || demandIndex < 0) {
    throw new Error(
      'CSV columns not recognised. Required columns: Date, Category, Demand Index. ' +
      'Accepted alternatives include Timestamp/Month, Technology/Domain and Demand/Popularity/Mentions/Volume.'
    );
  }

  const records = [];
  rows.slice(1).forEach(function(row) {
    records.push({
      dateText: valueAt_(row, dateIndex),
      categoryText: valueAt_(row, categoryIndex),
      demandText: valueAt_(row, demandIndex),
      volumeText: volumeIndex >= 0 ? valueAt_(row, volumeIndex) : ''
    });
  });

  return { headers: rows[0], records: records };
}

function normalizeHeader_(value) {
  return String(value || '').replace(/^\uFEFF/, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function findHeader_(headers, names) {
  for (let i = 0; i < names.length; i++) {
    const idx = headers.indexOf(names[i]);
    if (idx >= 0) return idx;
  }
  return -1;
}

function valueAt_(row, index) {
  return index >= 0 && index < row.length ? String(row[index] || '').trim() : '';
}

function cleanRecords_(records) {
  let missingCells = 0;
  let droppedRows = 0;
  let duplicatesRemoved = 0;
  let imputedDemand = 0;

  const staged = records.map(function(r) {
    const date = parseDate_(r.dateText);
    const category = normalizeCategory_(r.categoryText);
    const demand = parseNumber_(r.demandText);
    const volume = parseNumber_(r.volumeText);

    if (!r.dateText) missingCells++;
    if (!r.categoryText) missingCells++;
    if (r.demandText === '' || demand === null) missingCells++;

    return {
      date: date,
      category: category,
      demand: demand,
      volume: volume
    };
  });

  const categoryTotals = {};
  let globalTotal = 0;
  let globalCount = 0;

  staged.forEach(function(r) {
    if (r.demand !== null && r.category) {
      categoryTotals[r.category] = categoryTotals[r.category] || { total: 0, count: 0 };
      categoryTotals[r.category].total += r.demand;
      categoryTotals[r.category].count++;
      globalTotal += r.demand;
      globalCount++;
    }
  });

  if (!globalCount) {
    throw new Error('The Demand Index column has no valid numeric values. Check your CSV data.');
  }

  const globalMean = globalTotal / globalCount;
  const seen = {};
  const clean = [];

  staged.forEach(function(r) {
    if (!r.date || !r.category) {
      droppedRows++;
      return;
    }

    if (r.demand === null) {
      const group = categoryTotals[r.category];
      r.demand = group && group.count ? group.total / group.count : globalMean;
      imputedDemand++;
    }

    const key = [
      formatDate_(r.date),
      r.category.toLowerCase(),
      round6_(r.demand),
      r.volume === null ? '' : round6_(r.volume)
    ].join('|');

    if (seen[key]) {
      duplicatesRemoved++;
      return;
    }
    seen[key] = true;

    clean.push({
      date: r.date,
      dateText: formatDate_(r.date),
      month: Utilities.formatDate(r.date, Session.getScriptTimeZone(), 'yyyy-MM'),
      category: r.category,
      demand: Number(r.demand),
      volume: r.volume === null ? '' : Number(r.volume)
    });
  });

  clean.sort(function(a, b) {
    return a.date.getTime() - b.date.getTime() || a.category.localeCompare(b.category);
  });

  return {
    records: clean,
    stats: {
      inputRows: records.length,
      missingCells: missingCells,
      duplicatesRemoved: duplicatesRemoved,
      droppedRows: droppedRows,
      imputedDemand: imputedDemand,
      cleanedRows: clean.length
    }
  };
}

function parseDate_(value) {
  const s = String(value || '').trim();
  if (!s) return null;

  let m = s.match(/^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?$/);
  if (m) {
    const y = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3] || 1);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return new Date(y, month - 1, day);
  }

  // Common MM/DD/YYYY format.
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) {
    const month = Number(m[1]);
    const day = Number(m[2]);
    const year = Number(m[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return new Date(year, month - 1, day);
  }

  const parsed = new Date(s);
  return isNaN(parsed.getTime()) ? null : parsed;
}

function parseNumber_(value) {
  const s = String(value === null || value === undefined ? '' : value).trim().replace(/,/g, '');
  if (!s) return null;
  const n = Number(s);
  return isFinite(n) ? n : null;
}

function normalizeCategory_(value) {
  const raw = String(value || '').trim().replace(/\s+/g, ' ');
  if (!raw) return '';
  const key = raw.toLowerCase().replace(/[^a-z0-9]/g, '');

  const aliases = {
    'aiml': 'AI/ML',
    'artificialintelligence': 'AI/ML',
    'machinelearning': 'AI/ML',
    'cloud': 'Cloud Computing',
    'cloudcomputing': 'Cloud Computing',
    'cybersecurity': 'Cybersecurity',
    'cybersecuritytools': 'Cybersecurity',
    'programming': 'Programming',
    'programminglanguages': 'Programming'
  };
  if (aliases[key]) return aliases[key];

  return raw.split(' ').map(function(word) {
    return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  }).join(' ');
}

function aggregateMonthly_(records) {
  const groups = {};
  records.forEach(function(r) {
    const key = r.month + '|' + r.category;
    if (!groups[key]) groups[key] = { month: r.month, category: r.category, total: 0, count: 0 };
    groups[key].total += r.demand;
    groups[key].count++;
  });

  return Object.keys(groups).map(function(key) {
    const g = groups[key];
    return { month: g.month, category: g.category, value: g.total / g.count, count: g.count };
  }).sort(function(a, b) {
    return a.month.localeCompare(b.month) || a.category.localeCompare(b.category);
  });
}

function groupByCategory_(monthly) {
  const grouped = {};
  monthly.forEach(function(p) {
    if (!grouped[p.category]) grouped[p.category] = [];
    grouped[p.category].push(p);
  });
  return grouped;
}

function fitLinearRegression_(values) {
  const n = values.length;
  const xs = values.map(function(_, i) { return i; });
  const meanX = xs.reduce(function(a, b) { return a + b; }, 0) / n;
  const meanY = values.reduce(function(a, b) { return a + b; }, 0) / n;

  let numerator = 0;
  let denominator = 0;
  for (let i = 0; i < n; i++) {
    numerator += (xs[i] - meanX) * (values[i] - meanY);
    denominator += Math.pow(xs[i] - meanX, 2);
  }

  const slope = denominator ? numerator / denominator : 0;
  const intercept = meanY - slope * meanX;
  return { slope: slope, intercept: intercept };
}

function calculateMetrics_(actual, predicted) {
  let abs = 0;
  let squared = 0;
  for (let i = 0; i < actual.length; i++) {
    const error = actual[i] - predicted[i];
    abs += Math.abs(error);
    squared += error * error;
  }
  return {
    mae: round2_(abs / actual.length),
    rmse: round2_(Math.sqrt(squared / actual.length))
  };
}

/* ------------------------------- UTILITIES -------------------------------- */

function buildDatasetSummary_(records, fileName) {
  const clean = cleanRecords_(records);
  const categories = Array.from(new Set(clean.records.map(function(r) { return r.category; }))).sort();
  const dates = clean.records.map(function(r) { return r.date.getTime(); });

  return {
    fileName: fileName,
    totalRecords: records.length,
    validRecords: clean.records.length,
    categoryCount: categories.length,
    categories: categories,
    dateFrom: dates.length ? formatDate_(new Date(Math.min.apply(null, dates))) : '--',
    dateTo: dates.length ? formatDate_(new Date(Math.max.apply(null, dates))) : '--'
  };
}

function makeRawPreview_(records) {
  return records.slice(0, TP_CONFIG.PREVIEW_ROWS).map(function(r) {
    return {
      date: r.dateText || '',
      category: r.categoryText || '',
      demand: r.demandText || '',
      volume: r.volumeText || ''
    };
  });
}

function makeCleanPreview_(records) {
  return records.slice(0, TP_CONFIG.PREVIEW_ROWS).map(function(r) {
    return {
      date: r.dateText,
      category: r.category,
      demand: round2_(r.demand),
      volume: r.volume
    };
  });
}

function formatPoint_(p) {
  return {
    date: p.month,
    category: p.category,
    value: round2_(p.value),
    records: p.count
  };
}

function formatDate_(date) {
  return Utilities.formatDate(date, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function addMonths_(yyyyMm, offset) {
  const parts = yyyyMm.split('-');
  const d = new Date(Number(parts[0]), Number(parts[1]) - 1 + offset, 1);
  return Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM');
}

function round1_(n) { return Math.round(Number(n) * 10) / 10; }
function round2_(n) { return Math.round(Number(n) * 100) / 100; }
function round6_(n) { return Math.round(Number(n) * 1000000) / 1000000; }

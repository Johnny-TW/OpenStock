import { HttpService } from '@nestjs/axios';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Logger, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { of, throwError } from 'rxjs';
import { PrismaService } from '../prisma/prisma.service';
import { StockService } from './stock.service';

const mockYahoo = {
  quote: jest.fn(),
  quoteSummary: jest.fn(),
  chart: jest.fn(),
};

jest.mock('yahoo-finance2', () => ({
  __esModule: true,
  default: function YahooFinance() {
    return {
      quote: (...args: unknown[]) => mockYahoo.quote(...args),
      quoteSummary: (...args: unknown[]) => mockYahoo.quoteSummary(...args),
      chart: (...args: unknown[]) => mockYahoo.chart(...args),
    };
  },
}));

const DAILY_URL = 'STOCK_DAY_ALL';
const INDUSTRY_URL = 'opendata/t187ap14_L';

const dailyRow = (code: string, name: string, volume: string, close: string, change: string) => [
  code,
  name,
  volume,
  '0',
  '0',
  '0',
  '0',
  close,
  change,
  '0',
];

const twseDaily = (rows: string[][], stat = 'OK') => ({
  stat,
  date: '20261204',
  title: '115年12月04日 每日收盤行情（全部）',
  fields: [],
  data: rows,
  notes: [],
});

const industryRows = [
  { 公司代號: '2330', 產業別: '半導體業' },
  { 公司代號: '2317', 產業別: '其他電子業' },
  { 公司代號: '2882', 產業別: '金融保險業' },
];

describe('StockService', () => {
  let service: StockService;
  let routes: Record<string, unknown>;
  let httpService: { get: jest.Mock };
  let cache: { get: jest.Mock; set: jest.Mock };
  let prisma: {
    dailyStockPrice: {
      findMany: jest.Mock;
      createMany: jest.Mock;
    };
  };

  beforeEach(async () => {
    jest.spyOn(StockService.prototype, 'onModuleInit').mockResolvedValue(undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();

    routes = {};
    httpService = {
      get: jest.fn((url: string) => {
        const key = Object.keys(routes).find((k) => url.includes(k));
        if (!key) return throwError(() => new Error(`未設定的 URL：${url}`));
        const value = routes[key];
        if (value instanceof Error) return throwError(() => value);
        return of({ data: value });
      }),
    };
    cache = { get: jest.fn().mockResolvedValue(undefined), set: jest.fn() };
    prisma = {
      dailyStockPrice: {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    mockYahoo.quote.mockReset();
    mockYahoo.quoteSummary.mockReset();
    mockYahoo.chart.mockReset();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StockService,
        { provide: HttpService, useValue: httpService },
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: cache },
      ],
    }).compile();

    service = module.get<StockService>(StockService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('getDailyAll', () => {
    it('應在快取命中時直接回傳，不呼叫 TWSE', async () => {
      const cached = { date: '20261204', data: [], total: 0 };
      cache.get.mockResolvedValue(cached);

      const result = await service.getDailyAll();

      expect(result).toBe(cached);
      expect(httpService.get).not.toHaveBeenCalled();
    });

    it('應解析 JSON 回應、補上產業別並寫入快取', async () => {
      routes[DAILY_URL] = JSON.stringify(
        twseDaily([dailyRow('2330', '台積電', '1,000', '1,000.00', '10.00')]),
      );
      routes[INDUSTRY_URL] = industryRows;

      const result = await service.getDailyAll();

      expect(result.total).toBe(1);
      expect(result.date).toBe('20261204');
      expect(result.data[0]).toMatchObject({
        code: '2330',
        name: '台積電',
        closingPrice: '1,000.00',
        change: '10.00',
        industry: '半導體業',
      });
      expect(cache.set).toHaveBeenCalledWith('stock:daily-all', result, 5 * 60 * 1000);
    });

    it('應解析 CSV 回應並把民國日期轉為西元', async () => {
      const csv = [
        '"日期","證券代號","證券名稱","成交股數","成交金額","開盤價","最高價","最低價","收盤價","漲跌價差","成交筆數"',
        '"1151204","2330","台積電","1,000","0","0","0","0","1,000.00","10.00","0"',
        '說明文字',
      ].join('\n');
      routes[DAILY_URL] = csv;
      routes[INDUSTRY_URL] = industryRows;

      const result = await service.getDailyAll();

      expect(result.date).toBe('20261204');
      expect(result.title).toBe('115年12月04日 每日收盤行情（全部）');
      expect(result.data).toHaveLength(1);
      expect(result.data[0]).toMatchObject({ code: '2330', closingPrice: '1,000.00' });
    });

    it('應在 TWSE 回傳異常時回傳空結果且不寫入快取', async () => {
      routes[DAILY_URL] = twseDaily([], '很抱歉，沒有符合條件的資料!');
      routes[INDUSTRY_URL] = industryRows;

      const result = await service.getDailyAll();

      expect(result).toEqual({ date: '', title: '', notes: [], fields: [], data: [], total: 0 });
      expect(cache.set).not.toHaveBeenCalled();
    });
  });

  describe('getDailyAllPaged / getTopMovers / getDailyByCodes', () => {
    beforeEach(() => {
      routes[DAILY_URL] = twseDaily([
        dailyRow('2330', '台積電', '30,000', '1,000.00', '50.00'),
        dailyRow('2317', '鴻海', '50,000', '200.00', '-10.00'),
        dailyRow('2882', '國泰金', '10,000', '60.00', '0.00'),
        dailyRow('2454', '聯發科', '5,000', '--', '0.00'),
      ]);
      routes[INDUSTRY_URL] = industryRows;
    });

    it('應依關鍵字篩選代號或名稱', async () => {
      const result = await service.getDailyAllPaged({ search: '鴻' });

      expect(result.total).toBe(1);
      expect(result.data[0].code).toBe('2317');
    });

    it('應依產業篩選並回傳排序後的產業清單', async () => {
      const result = await service.getDailyAllPaged({ industry: '金融保險業' });

      expect(result.data.map((s) => s.code)).toEqual(['2882']);
      expect(result.industries).toEqual(
        ['半導體業', '其他電子業', '金融保險業'].sort((a, b) => a.localeCompare(b)),
      );
    });

    it('應依成交量由大到小排序並正確分頁', async () => {
      const result = await service.getDailyAllPaged({
        sortBy: 'tradeVolume',
        sortDir: 'desc',
        page: 2,
        pageSize: 2,
      });

      expect(result.totalPages).toBe(2);
      expect(result.page).toBe(2);
      expect(result.data.map((s) => s.code)).toEqual(['2882', '2454']);
    });

    it('應依漲跌幅升冪排序', async () => {
      const result = await service.getDailyAllPaged({ sortBy: 'changePercent', sortDir: 'asc' });

      expect(result.data[0].code).toBe('2317');
      expect(result.data[result.data.length - 1].code).toBe('2330');
    });

    it('應把超出範圍的頁碼夾回最後一頁', async () => {
      const result = await service.getDailyAllPaged({ page: 99, pageSize: 20 });

      expect(result.page).toBe(1);
      expect(result.totalPages).toBe(1);
    });

    it('應回傳漲幅與跌幅排行，並排除無收盤價的股票', async () => {
      const result = await service.getTopMovers(5);

      expect(result.gainers.map((s) => s.code)).toEqual(['2330']);
      expect(result.losers.map((s) => s.code)).toEqual(['2317']);
    });

    it('應依代號清單回傳對應股票', async () => {
      const result = await service.getDailyByCodes([' 2330 ', '9999']);

      expect(result.map((s) => s.code)).toEqual(['2330']);
    });

    it('應在代號清單為空時不呼叫 API', async () => {
      const result = await service.getDailyByCodes([]);

      expect(result).toEqual([]);
      expect(httpService.get).not.toHaveBeenCalled();
    });
  });

  describe('getValuation', () => {
    it('應在快取命中時直接回傳', async () => {
      const cached = { data: [], total: 0 };
      cache.get.mockResolvedValue(cached);

      await expect(service.getValuation()).resolves.toBe(cached);
      expect(httpService.get).not.toHaveBeenCalled();
    });

    it('應轉換估值資料並寫入快取', async () => {
      routes.BWIBBU_ALL = {
        stat: 'OK',
        date: '20261204',
        title: '估值',
        fields: [],
        notes: [],
        data: [['2330', '台積電', '25.1', '1.5', '6.2']],
      };

      const result = await service.getValuation();

      expect(result.data[0]).toEqual({
        code: '2330',
        name: '台積電',
        peRatio: '25.1',
        dividendYield: '1.5',
        pbRatio: '6.2',
        dividendYear: '',
        financialYear: '',
      });
      expect(cache.set).toHaveBeenCalledWith('stock:valuation', result, 10 * 60 * 1000);
    });

    it('應在 TWSE 回傳異常時回傳空結果', async () => {
      routes.BWIBBU_ALL = { stat: 'ERROR', data: [] };

      const result = await service.getValuation();

      expect(result.total).toBe(0);
    });
  });

  describe('getMarketIndex', () => {
    it('應轉換大盤指數欄位', async () => {
      routes['exchangeReport/MI_INDEX'] = [
        {
          日期: '1151204',
          指數: '發行量加權股價指數',
          收盤指數: '23,000.00',
          漲跌: '+',
          漲跌點數: '100.00',
          漲跌百分比: '0.44',
        },
      ];

      const result = await service.getMarketIndex();

      expect(result).toEqual({
        data: [
          {
            date: '1151204',
            name: '發行量加權股價指數',
            closingIndex: '23,000.00',
            direction: '+',
            changePoints: '100.00',
            changePercent: '0.44',
          },
        ],
        total: 1,
      });
    });
  });

  describe('getPeRatioRanking', () => {
    it('應排除本益比為 0 的股票並由低到高排序', async () => {
      routes['exchangeReport/BWIBBU_ALL'] = [
        { Code: '2330', Name: '台積電', PEratio: '25.00', DividendYield: '1.5', PBratio: '6' },
        { Code: '2882', Name: '國泰金', PEratio: '10.00', DividendYield: '4', PBratio: '1' },
        { Code: '2317', Name: '鴻海', PEratio: '-', DividendYield: '3', PBratio: '1.5' },
      ];
      routes[INDUSTRY_URL] = industryRows;

      const result = await service.getPeRatioRanking();

      expect(result.data.map((s) => s.code)).toEqual(['2882', '2330']);
      expect(result.data[0].industry).toBe('金融保險業');
    });
  });

  describe('getNews', () => {
    it('應把民國日期轉成西元並依日期由新到舊排序', async () => {
      routes['news/newsList'] = [
        { Title: '舊新聞', Url: 'https://a', Date: '1151201' },
        { Title: '新新聞', Url: 'https://b', Date: '1151204' },
      ];

      const result = await service.getNews();

      expect(result.data).toEqual([
        { title: '新新聞', url: 'https://b', date: '2026-12-04' },
        { title: '舊新聞', url: 'https://a', date: '2026-12-01' },
      ]);
    });
  });

  describe('getYahooTwStockNews', () => {
    it('應解析 RSS 並只保留 Yahoo 股市網址', async () => {
      routes['tw.stock.yahoo.com/rss'] = `
        <rss><channel>
          <item>
            <title><![CDATA[台積電創新高 - yahoo.com]]></title>
            <link>https://tw.stock.yahoo.com/news/1</link>
            <pubDate>Fri, 04 Dec 2026 08:00:00 GMT</pubDate>
            <description><![CDATA[<img src="https://img/1.jpg"/>外資買超]]></description>
          </item>
          <item>
            <title>外站新聞</title>
            <link>https://other.com/news/2</link>
          </item>
          <item>
            <title></title>
            <link>https://tw.stock.yahoo.com/news/3</link>
          </item>
        </channel></rss>`;

      const result = await service.getYahooTwStockNews();

      expect(result.total).toBe(1);
      expect(result.data[0]).toEqual({
        title: '台積電創新高',
        url: 'https://tw.stock.yahoo.com/news/1',
        date: '2026-12-04',
        summary: '外資買超',
        source: 'Yahoo奇摩股市',
        image: 'https://img/1.jpg',
      });
    });

    it('應在抓取失敗時回傳空清單', async () => {
      routes['tw.stock.yahoo.com/rss'] = new Error('timeout');

      await expect(service.getYahooTwStockNews()).resolves.toEqual({ data: [], total: 0 });
    });
  });

  describe('getAllNews', () => {
    it('應整合四種來源的新聞', async () => {
      routes['tw.stock.yahoo.com/rss'] = '<rss></rss>';
      routes['news.google.com'] = '<rss></rss>';
      routes['news/newsList'] = [];

      const result = await service.getAllNews();

      expect(Object.keys(result)).toEqual(['twStock', 'usStock', 'international', 'twse']);
      expect(cache.set).toHaveBeenCalledWith('stock:news:all', result, 10 * 60 * 1000);
    });
  });

  describe('saveDailyStockPrices', () => {
    it('應只儲存有產業別且收盤價大於 0 的股票', async () => {
      routes[DAILY_URL] = twseDaily([
        dailyRow('2330', '台積電', '30,000,000', '1,000.00', '50.00'),
        dailyRow('0050', '元大台灣50', '10,000', '180.00', '1.00'),
        dailyRow('2317', '鴻海', '5,000', '--', '0.00'),
      ]);
      routes[INDUSTRY_URL] = industryRows;
      prisma.dailyStockPrice.createMany.mockResolvedValue({ count: 1 });

      const count = await service.saveDailyStockPrices();

      expect(count).toBe(1);
      expect(prisma.dailyStockPrice.createMany).toHaveBeenCalledWith({
        data: [
          {
            date: '20261204',
            code: '2330',
            name: '台積電',
            closingPrice: 1000,
            change: 50,
            tradeVolume: 30000,
            industry: '半導體業',
          },
        ],
        skipDuplicates: true,
      });
    });

    it('應在 TWSE 資料異常時跳過儲存', async () => {
      routes[DAILY_URL] = twseDaily([], 'ERROR');
      routes[INDUSTRY_URL] = industryRows;

      await expect(service.saveDailyStockPrices()).resolves.toBe(0);
      expect(prisma.dailyStockPrice.createMany).not.toHaveBeenCalled();
    });
  });

  describe('findMissingDailyDates', () => {
    it('應只回傳資料庫尚未存在的平日', async () => {
      prisma.dailyStockPrice.findMany.mockResolvedValue([{ date: '20240102' }]);

      const result = await service.findMissingDailyDates('20240101', '20240107');

      expect(result).toEqual(['20240101', '20240103', '20240104', '20240105']);
    });
  });

  describe('backfillDailyStockPrices', () => {
    it('應在沒有缺漏日期時直接結束', async () => {
      jest.spyOn(service, 'findMissingDailyDates').mockResolvedValue([]);

      await expect(service.backfillDailyStockPrices('20240101', '20240105')).resolves.toEqual([]);
      expect(httpService.get).not.toHaveBeenCalled();
    });

    it('應補存缺漏日期並帶入漲跌正負號', async () => {
      jest.spyOn(service, 'findMissingDailyDates').mockResolvedValue(['20240102']);
      routes[INDUSTRY_URL] = industryRows;
      routes['exchangeReport/MI_INDEX'] = {
        stat: 'OK',
        tables: [
          { fields: ['指數'], data: [['x']] },
          {
            fields: ['證券代號', '證券名稱', '成交股數', '收盤價', '漲跌(+/-)', '漲跌價差'],
            data: [
              ['2317', '鴻海', '20,000', '100.00', '<p style= color:green>-</p>', '2.00'],
              ['9999', '無產業', '1,000', '10.00', '+', '1.00'],
            ],
          },
        ],
      };
      prisma.dailyStockPrice.createMany.mockResolvedValue({ count: 1 });

      const result = await service.backfillDailyStockPrices('20240101', '20240105');

      expect(result).toEqual([{ date: '20240102', count: 1 }]);
      expect(prisma.dailyStockPrice.createMany).toHaveBeenCalledWith({
        data: [
          {
            date: '20240102',
            code: '2317',
            name: '鴻海',
            closingPrice: 100,
            change: -2,
            tradeVolume: 20,
            industry: '其他電子業',
          },
        ],
        skipDuplicates: true,
      });
    });

    it('應把非交易日記下來，之後不再列為缺漏', async () => {
      jest.spyOn(service, 'findMissingDailyDates').mockResolvedValueOnce(['20240102']);
      routes[INDUSTRY_URL] = industryRows;
      routes['exchangeReport/MI_INDEX'] = { stat: '很抱歉，沒有符合條件的資料!' };

      const result = await service.backfillDailyStockPrices('20240101', '20240105');

      expect(result).toEqual([]);
      prisma.dailyStockPrice.findMany.mockResolvedValue([]);
      const missing = await service.findMissingDailyDates('20240102', '20240102');
      expect(missing).toEqual([]);
    });

    it('應在已有補存作業進行中時略過', async () => {
      let release: (v: string[]) => void = () => {};
      jest
        .spyOn(service, 'findMissingDailyDates')
        .mockImplementation(() => new Promise((resolve) => (release = resolve)));

      const first = service.backfillDailyStockPrices('20240101', '20240105');
      const second = await service.backfillDailyStockPrices('20240101', '20240105');
      release([]);
      await first;

      expect(second).toEqual([]);
      expect(service.findMissingDailyDates).toHaveBeenCalledTimes(1);
    });
  });

  describe('getHeatmap', () => {
    it('應依產業分組並以成交量排序產業', async () => {
      routes[DAILY_URL] = twseDaily([
        dailyRow('2330', '台積電', '30,000,000', '1,000.00', '50.00'),
        dailyRow('2317', '鴻海', '50,000,000', '200.00', '-10.00'),
        dailyRow('9999', '無產業', '10,000', '10.00', '0.00'),
      ]);
      routes[INDUSTRY_URL] = industryRows;

      const result = await service.getHeatmap('1d');

      expect(result.date).toBe('20261204');
      expect(result.data.map((i) => i.industry)).toEqual(['其他電子業', '半導體業']);
      expect(result.data[1].stocks[0]).toEqual({
        code: '2330',
        name: '台積電',
        changePercent: 5.26,
        closingPrice: 1000,
        change: '50.00',
        tradeVolume: 30000,
      });
      expect(prisma.dailyStockPrice.findMany).not.toHaveBeenCalled();
    });

    it('應在週期模式下用歷史收盤價計算漲跌幅', async () => {
      routes[DAILY_URL] = twseDaily([dailyRow('2330', '台積電', '30,000', '1,100.00', '0')]);
      routes[INDUSTRY_URL] = industryRows;
      prisma.dailyStockPrice.findMany
        .mockResolvedValueOnce(
          Array.from({ length: 10 }, (_, i) => ({
            date: `202612${String(10 - i).padStart(2, '0')}`,
          })),
        )
        .mockResolvedValueOnce([{ code: '2330', closingPrice: 1000 }]);

      const result = await service.getHeatmap('1w');

      expect(prisma.dailyStockPrice.findMany).toHaveBeenLastCalledWith({
        where: { date: '20261206' },
        select: { code: true, closingPrice: true },
      });
      expect(result.data[0].stocks[0]).toMatchObject({ changePercent: 10, change: '+100.00' });
    });

    it('應在 TWSE 資料異常時回傳空熱力圖', async () => {
      routes[DAILY_URL] = twseDaily([], 'ERROR');
      routes[INDUSTRY_URL] = industryRows;

      await expect(service.getHeatmap()).resolves.toEqual({ data: [], total: 0, date: '' });
    });
  });

  describe('getStockDetail', () => {
    it('應對台股代號加上 .TW 並優先使用 TWSE 中文名稱', async () => {
      routes[DAILY_URL] = twseDaily([dailyRow('2330', '台積電', '1', '1', '0')]);
      mockYahoo.quote.mockResolvedValue({
        regularMarketPrice: 1000,
        shortName: 'TSMC',
        longName: 'Taiwan Semiconductor',
      });
      mockYahoo.quoteSummary.mockResolvedValue({
        summaryDetail: {
          trailingPE: 25,
          dividendYield: 0.015,
          exDividendDate: new Date('2026-06-12'),
        },
        assetProfile: { sector: 'Technology' },
      });

      const { data } = await service.getStockDetail('2330');

      expect(mockYahoo.quote).toHaveBeenCalledWith('2330.TW');
      expect(data).toMatchObject({
        symbol: '2330',
        name: '台積電',
        longName: 'Taiwan Semiconductor',
        price: 1000,
        peRatio: 25,
        dividendYield: 1.5,
        exDividendDate: '2026-06-12',
        sector: 'Technology',
      });
    });

    it('應在 Yahoo 查詢失敗時拋出 NotFoundException', async () => {
      mockYahoo.quote.mockRejectedValue(new Error('Not Found'));
      mockYahoo.quoteSummary.mockResolvedValue({});

      await expect(service.getStockDetail('AAPL')).rejects.toThrow(NotFoundException);
      expect(mockYahoo.quote).toHaveBeenCalledWith('AAPL');
    });
  });

  describe('getStockHistory', () => {
    it('應過濾無收盤價的資料並四捨五入至小數兩位', async () => {
      mockYahoo.chart.mockResolvedValue({
        quotes: [
          { date: '2026-12-01', close: 100.456, open: 99.111, high: 101, low: 98, volume: 10 },
          { date: '2026-12-02', close: null, open: null, high: null, low: null, volume: null },
        ],
      });

      const result = await service.getStockHistory('2330', '1m');

      expect(mockYahoo.chart).toHaveBeenCalledWith(
        '2330.TW',
        expect.objectContaining({ interval: '1d' }),
      );
      expect(result).toEqual({
        symbol: '2330',
        period: '1m',
        total: 1,
        data: [
          {
            date: '2026-12-01T00:00:00.000Z',
            close: 100.46,
            open: 99.11,
            high: 101,
            low: 98,
            volume: 10,
          },
        ],
      });
    });

    it('應在不支援的週期時使用 1m 設定', async () => {
      mockYahoo.chart.mockResolvedValue({ quotes: [] });

      await service.getStockHistory('AAPL', 'unknown');

      expect(mockYahoo.chart).toHaveBeenCalledWith(
        'AAPL',
        expect.objectContaining({ interval: '1d' }),
      );
    });

    it('應在 Yahoo 失敗時往外拋出錯誤', async () => {
      mockYahoo.chart.mockRejectedValue(new Error('rate limited'));

      await expect(service.getStockHistory('2330', '1y')).rejects.toThrow('rate limited');
    });
  });
});

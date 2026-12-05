import { HttpService } from '@nestjs/axios';
import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { of, throwError } from 'rxjs';
import { EmbeddingService } from '../embedding/embedding.service';
import { PrismaService } from '../prisma/prisma.service';
import { StockService } from '../stock/stock.service';
import { AnalysisService } from './analysis.service';

const mockStream = jest.fn();

jest.mock('@anthropic-ai/sdk', () => ({
  __esModule: true,
  default: function Anthropic() {
    return { messages: { stream: (...args: unknown[]) => mockStream(...args) } };
  },
}));

jest.mock('../stock/stock.service', () => ({
  StockService: class StockService {},
}));

interface HistoryRow {
  date: string;
  volume: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

interface PrivateApi {
  extractJson(raw: string): string;
  selectCandidates(
    stocks: {
      code: string;
      name: string;
      tradeVolume?: string;
      closingPrice?: string;
      change?: string;
    }[],
    institutional: string,
  ): { code: string }[];
  parseMarketChangePercent(marketIndex: string): number;
  detectCandlePatterns(history: HistoryRow[]): string[];
  calculateIndicators(history: HistoryRow[]): Record<string, unknown> | undefined;
  calculateSupportResistance(history: HistoryRow[]): { support: number; resistance: number };
  storeNewsEmbeddings(news: { title: string; summary?: string; source: string }[]): Promise<void>;
  findRelatedNews(code: string, name: string, industry: string): Promise<string[]>;
}

const row = (date: string, close: number, extra: Partial<HistoryRow> = {}): HistoryRow => ({
  date,
  volume: 1000,
  open: close,
  high: close + 1,
  low: close - 1,
  close,
  ...extra,
});

const risingHistory = (days: number): HistoryRow[] =>
  Array.from({ length: days }, (_, i) => row(`D${String(i).padStart(3, '0')}`, 100 + i));

const textEvents = (...texts: string[]) =>
  (async function* () {
    yield { type: 'message_start' };
    for (const text of texts) {
      yield { type: 'content_block_delta', delta: { type: 'text_delta', text } };
    }
  })();

const collect = async <T>(gen: AsyncGenerator<T>): Promise<T[]> => {
  const out: T[] = [];
  for await (const item of gen) out.push(item);
  return out;
};

describe('AnalysisService', () => {
  let service: AnalysisService;
  let priv: PrivateApi;
  let routes: Record<string, unknown>;
  let httpService: { get: jest.Mock };
  let stockService: { getAllNews: jest.Mock; getIndustryMapPublic: jest.Mock };
  let embeddingService: { embed: jest.Mock; embedBatch: jest.Mock };
  let prisma: {
    analysisCache: { findUnique: jest.Mock; upsert: jest.Mock };
    newsEmbedding: { count: jest.Mock };
    $executeRaw: jest.Mock;
    $queryRaw: jest.Mock;
  };

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    mockStream.mockReset();

    routes = {};
    httpService = {
      get: jest.fn((url: string) => {
        const key = Object.keys(routes).find((k) => url.includes(k));
        if (!key) return throwError(() => new Error(`未設定的 URL：${url}`));
        return of({ data: routes[key] });
      }),
    };
    stockService = {
      getAllNews: jest.fn().mockResolvedValue({
        twStock: { data: [{ title: '台積電法說會', summary: '營收創新高' }] },
        usStock: { data: [] },
        international: { data: [] },
        twse: { data: [] },
      }),
      getIndustryMapPublic: jest.fn().mockResolvedValue(new Map([['2330', '半導體業']])),
    };
    embeddingService = {
      embed: jest.fn().mockResolvedValue([0.1, 0.2]),
      embedBatch: jest.fn().mockResolvedValue([[0.1], [0.2]]),
    };
    prisma = {
      analysisCache: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
      newsEmbedding: { count: jest.fn().mockResolvedValue(1) },
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnalysisService,
        { provide: HttpService, useValue: httpService },
        { provide: StockService, useValue: stockService },
        { provide: PrismaService, useValue: prisma },
        { provide: EmbeddingService, useValue: embeddingService },
      ],
    }).compile();

    service = module.get<AnalysisService>(AnalysisService);
    priv = service as unknown as PrivateApi;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('getCachedAnalysis', () => {
    it('應在沒有今日快取時回傳 null', async () => {
      await expect(service.getCachedAnalysis()).resolves.toBeNull();
      expect(prisma.analysisCache.findUnique).toHaveBeenCalledWith({
        where: { date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) as string },
      });
    });

    it('應回傳今日快取的分析結果', async () => {
      const cached = { marketOverview: '盤勢偏多' };
      prisma.analysisCache.findUnique.mockResolvedValue({ result: cached });

      await expect(service.getCachedAnalysis()).resolves.toEqual(cached);
    });
  });

  describe('analyzeMarket', () => {
    it('應在未指定股票且有今日快取時直接回傳快取', async () => {
      const cached = { marketOverview: '快取結果' };
      prisma.analysisCache.findUnique.mockResolvedValue({ result: cached });

      await expect(service.analyzeMarket({})).resolves.toEqual(cached);
      expect(httpService.get).not.toHaveBeenCalled();
      expect(mockStream).not.toHaveBeenCalled();
    });

    it('應分析指定股票、解析 AI 回傳的 JSON，且不寫入每日快取', async () => {
      prisma.analysisCache.findUnique.mockResolvedValue({ result: { marketOverview: '快取' } });
      routes.STOCK_DAY_ALL = {
        stat: 'OK',
        date: '20261204',
        data: [
          ['2330', '台積電', '30,000', '0', '0', '0', '0', '1,000.00', '50.00'],
          ['2317', '鴻海', '50,000', '0', '0', '0', '0', '200.00', '-10.00'],
        ],
      };
      const finalMessage = jest.fn().mockResolvedValue({
        content: [
          {
            type: 'text',
            text: '```json\n{"marketOverview":"多頭","topPicks":[{"code":"2330","name":"台積電","scores":{"total":80}}],"risks":"匯率"}\n```',
          },
        ],
      });
      mockStream.mockReturnValue({ finalMessage });

      const result = await service.analyzeMarket({ stockCodes: ['2330'] });

      expect(result.marketOverview).toBe('多頭');
      expect(result.risks).toBe('匯率');
      expect(result.topPicks).toHaveLength(1);
      expect(result.topPicks[0]).toMatchObject({
        code: '2330',
        direction: '中性',
        signal: '觀望',
        scores: { fundamental: 0, total: 80 },
        bullishFactors: [],
      });
      expect(prisma.analysisCache.findUnique).not.toHaveBeenCalled();
      expect(prisma.analysisCache.upsert).not.toHaveBeenCalled();
      expect(mockStream).toHaveBeenCalledWith(
        expect.objectContaining({
          system: [expect.objectContaining({ cache_control: { type: 'ephemeral' } })],
        }),
      );
    });

    it('應在 AI 回傳無法解析的內容時拋出錯誤', async () => {
      routes.STOCK_DAY_ALL = { stat: 'OK', data: [] };
      mockStream.mockReturnValue({
        finalMessage: jest.fn().mockResolvedValue({ content: [{ type: 'text', text: '{壞掉的' }] }),
      });

      await expect(service.analyzeMarket({ stockCodes: ['2330'] })).rejects.toThrow(
        'AI 分析結果解析失敗，請重試',
      );
    });

    it('應在未指定股票且無快取時把結果寫入每日快取', async () => {
      routes.STOCK_DAY_ALL = { stat: 'OK', data: [] };
      mockStream.mockReturnValue({
        finalMessage: jest
          .fn()
          .mockResolvedValue({ content: [{ type: 'text', text: '{"marketOverview":"盤整"}' }] }),
      });

      const result = await service.analyzeMarket({});

      expect(result.marketOverview).toBe('盤整');
      expect(prisma.analysisCache.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            result: expect.objectContaining({ marketOverview: '盤整' }) as object,
          }) as object,
        }),
      );
    });
  });

  describe('analyzeMarketStream', () => {
    it('應在有今日快取時依序輸出進度訊息與快取結果', async () => {
      const cached = { marketOverview: '快取結果' };
      prisma.analysisCache.findUnique.mockResolvedValue({ result: cached });

      const chunks = await collect(service.analyzeMarketStream({}));

      expect(chunks).toEqual([
        { text: '正在收集市場資料...' },
        { text: '已有今日快取，直接回傳結果' },
        { result: cached },
      ]);
    });
  });

  describe('chatStream', () => {
    it('應逐字輸出 AI 回覆，並只帶入最近 10 則合法歷史訊息', async () => {
      mockStream.mockReturnValue(textEvents('你好', '，台積電'));
      const history = [
        { role: 'system', content: '不該被帶入' },
        ...Array.from({ length: 12 }, (_, i) => ({
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `第 ${i} 則`,
        })),
      ];

      const chunks = await collect(
        service.chatStream({ stockCode: '2330', message: '現在可以買嗎？', history }),
      );

      expect(chunks).toEqual(['你好', '，台積電']);
      const { messages, system } = mockStream.mock.calls[0][0] as {
        messages: { role: string; content: string }[];
        system: { text: string }[];
      };
      expect(messages).toHaveLength(11);
      expect(messages[0].content).toBe('第 2 則');
      expect(messages[10]).toEqual({ role: 'user', content: '現在可以買嗎？' });
      expect(system[0].text).toContain('(目前無法取得即時資料)');
    });

    it('應把即時行情、估值與相關新聞放進 system prompt', async () => {
      routes.STOCK_DAY_ALL = {
        stat: 'OK',
        data: [['2330', '台積電', '30,000', '0', '0', '0', '0', '1,000.00', '50.00']],
      };
      routes.BWIBBU_ALL = { stat: 'OK', data: [['2330', '台積電', '1.5', '0', '25.1']] };
      routes.t187ap05_L = [{ 公司代號: '2330', '去年同月增減(%)': '12.5' }];
      prisma.$queryRaw.mockResolvedValue([{ title: '台積電擴產', summary: '美國廠' }]);
      mockStream.mockReturnValue(textEvents('好的'));

      await collect(service.chatStream({ stockCode: '2330', message: '分析一下' }));

      const { system } = mockStream.mock.calls[0][0] as { system: { text: string }[] };
      expect(system[0].text).toContain('2330 台積電【半導體業】');
      expect(system[0].text).toContain('本益比 25.1 殖利率 1.5%');
      expect(system[0].text).toContain('月營收年增率 +12.5%');
      expect(system[0].text).toContain('1. 台積電擴產:美國廠');
      expect(embeddingService.embed).toHaveBeenCalledWith('2330 台積電 半導體業');
    });
  });

  describe('extractJson', () => {
    it('應從前後夾雜文字中取出 JSON 物件', () => {
      expect(priv.extractJson('分析如下：{"a":1}，以上')).toBe('{"a":1}');
    });

    it('應在找不到大括號時移除 markdown 程式碼區塊標記', () => {
      expect(priv.extractJson('```json\n[1,2]\n```')).toBe('[1,2]');
    });
  });

  describe('selectCandidates', () => {
    it('應排除非個股與零成交量，並依成交量、漲跌幅、法人買超去重合併', () => {
      const stocks = [
        {
          code: '00878',
          name: '國泰永續高股息',
          tradeVolume: '99,999',
          closingPrice: '180',
          change: '1',
        },
        { code: '2330', name: '台積電', tradeVolume: '30,000', closingPrice: '1000', change: '50' },
        { code: '2317', name: '鴻海', tradeVolume: '0', closingPrice: '200', change: '-10' },
        { code: '2882', name: '國泰金', tradeVolume: '10,000', closingPrice: '60', change: '0' },
      ];

      const result = priv.selectCandidates(stocks, '2882 國泰金: 外資100');

      expect(result.map((s) => s.code)).toEqual(['2330', '2882']);
    });

    it('應最多回傳 50 檔候選股', () => {
      const stocks = Array.from({ length: 80 }, (_, i) => ({
        code: String(1000 + i),
        name: `股票${i}`,
        tradeVolume: String(1000 + i),
        closingPrice: '100',
        change: String(i % 10),
      }));

      const institutional = stocks.map((s) => `${s.code} ${s.name}`).join('\n');
      expect(priv.selectCandidates(stocks, institutional)).toHaveLength(50);
    });
  });

  describe('parseMarketChangePercent', () => {
    it('應從加權指數字串算出漲跌幅', () => {
      const text = '發行量加權股價指數:20,100.00(漲跌 100.00)';

      expect(priv.parseMarketChangePercent(text)).toBeCloseTo(0.5, 5);
    });

    it('應在找不到加權指數時回傳 0', () => {
      expect(priv.parseMarketChangePercent('其他指數:100(漲跌 1)')).toBe(0);
    });
  });

  describe('detectCandlePatterns', () => {
    it('應在資料少於 3 筆時回傳空陣列', () => {
      expect(priv.detectCandlePatterns([row('D1', 100)])).toEqual([]);
    });

    it('應辨識十字線', () => {
      const history = [
        row('D1', 100),
        row('D2', 100),
        row('D3', 100, { open: 100, close: 100.05, high: 102, low: 98 }),
      ];

      expect(priv.detectCandlePatterns(history)).toContain('十字線');
    });

    it('應辨識多方吞噬與向上跳空缺口', () => {
      const history = [
        row('D1', 100),
        row('D2', 98, { open: 100, close: 98, high: 100.5, low: 97.5 }),
        row('D3', 103, { open: 97, close: 103, high: 103.5, low: 96.5 }),
      ];

      expect(priv.detectCandlePatterns(history)).toContain('多方吞噬(強勢反轉)');

      const gap = [
        row('D1', 100),
        row('D2', 100),
        row('D3', 110, { open: 108, high: 111, low: 107 }),
      ];
      expect(priv.detectCandlePatterns(gap)).toContain('向上跳空缺口');
    });

    it('應辨識連續紅K', () => {
      const history = Array.from({ length: 5 }, (_, i) =>
        row(`D${i}`, 101 + i, { open: 100 + i, high: 102 + i, low: 99 + i }),
      );

      expect(priv.detectCandlePatterns(history)).toContain('連續紅K(強勢)');
    });
  });

  describe('calculateSupportResistance', () => {
    it('應取目前價格下方第三近的低點為支撐、上方第三近的高點為壓力', () => {
      const history = [90, 95, 100, 110, 105, 102].map((c, i) => row(`D${i}`, c));

      expect(priv.calculateSupportResistance(history)).toEqual({ support: 94, resistance: 111 });
    });
  });

  describe('calculateIndicators', () => {
    it('應在資料少於 20 筆時回傳 undefined', () => {
      expect(priv.calculateIndicators(risingHistory(19))).toBeUndefined();
    });

    it('應在連續上漲時判定為多頭排列且 RSI 為 100', () => {
      const result = priv.calculateIndicators(risingHistory(60));

      expect(result).toMatchObject({
        ma5: 157,
        ma10: 154.5,
        ma20: 149.5,
        ma60: 129.5,
        rsi14: 100,
        trend: '多頭排列',
        volumeRatio: 1,
        high20: 160,
        low20: 139,
      });
      expect(result?.recentCloses).toHaveLength(30);
    });

    it('應在資料不足 60 筆時 MA60 為 0 且趨勢為盤整', () => {
      const result = priv.calculateIndicators(risingHistory(30));

      expect(result).toMatchObject({ ma60: 0, trend: '盤整' });
    });
  });

  describe('storeNewsEmbeddings', () => {
    it('應在今日已存過新聞向量時跳過', async () => {
      prisma.newsEmbedding.count.mockResolvedValue(3);

      await priv.storeNewsEmbeddings([{ title: '新聞', source: 'twse' }]);

      expect(embeddingService.embedBatch).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it('應批次轉向量並逐筆寫入', async () => {
      prisma.newsEmbedding.count.mockResolvedValue(0);

      await priv.storeNewsEmbeddings([
        { title: '新聞一', source: 'twse' },
        { title: '新聞二', summary: '摘要', source: 'twStock' },
      ]);

      expect(embeddingService.embedBatch).toHaveBeenCalledWith(['新聞一 ', '新聞二 摘要']);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    });
  });

  describe('findRelatedNews', () => {
    it('應回傳向量搜尋結果並合併標題與摘要', async () => {
      prisma.$queryRaw.mockResolvedValue([
        { title: '標題一', summary: '摘要一' },
        { title: '標題二', summary: '' },
      ]);

      await expect(priv.findRelatedNews('2330', '台積電', '半導體業')).resolves.toEqual([
        '標題一:摘要一',
        '標題二',
      ]);
    });

    it('應在向量搜尋失敗時回傳空陣列', async () => {
      embeddingService.embed.mockRejectedValue(new Error('OPENAI_API_KEY 未設定'));

      await expect(priv.findRelatedNews('2330', '台積電', '半導體業')).resolves.toEqual([]);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });
  });
});

import { Test, TestingModule } from '@nestjs/testing';
import { EmbeddingService } from './embedding.service';

const mockCreate = jest.fn();
const mockOpenAI = jest.fn().mockImplementation(() => ({
  embeddings: { create: mockCreate },
}));

jest.mock('openai', () => ({
  __esModule: true,
  default: function OpenAI(...args: unknown[]) {
    return mockOpenAI(...args);
  },
}));

describe('EmbeddingService', () => {
  let service: EmbeddingService;
  const originalKey = process.env.OPENAI_API_KEY;

  beforeEach(async () => {
    mockCreate.mockReset();
    mockOpenAI.mockClear();
    process.env.OPENAI_API_KEY = 'test-key';

    const module: TestingModule = await Test.createTestingModule({
      providers: [EmbeddingService],
    }).compile();

    service = module.get<EmbeddingService>(EmbeddingService);
  });

  afterAll(() => {
    process.env.OPENAI_API_KEY = originalKey;
  });

  describe('embed', () => {
    it('應呼叫 text-embedding-3-small 並回傳向量', async () => {
      mockCreate.mockResolvedValue({ data: [{ embedding: [0.1, 0.2, 0.3] }] });

      const result = await service.embed('台積電');

      expect(result).toEqual([0.1, 0.2, 0.3]);
      expect(mockOpenAI).toHaveBeenCalledWith({ apiKey: 'test-key' });
      expect(mockCreate).toHaveBeenCalledWith({
        model: 'text-embedding-3-small',
        input: '台積電',
      });
    });

    it('應將輸入文字截斷至 8000 字', async () => {
      mockCreate.mockResolvedValue({ data: [{ embedding: [1] }] });

      await service.embed('a'.repeat(9000));

      const { input } = mockCreate.mock.calls[0][0] as { input: string };
      expect(input).toHaveLength(8000);
    });

    it('應重複使用同一個 OpenAI client', async () => {
      mockCreate.mockResolvedValue({ data: [{ embedding: [1] }] });

      await service.embed('a');
      await service.embed('b');

      expect(mockOpenAI).toHaveBeenCalledTimes(1);
    });

    it('應在未設定 OPENAI_API_KEY 時拋出錯誤', async () => {
      delete process.env.OPENAI_API_KEY;

      await expect(service.embed('a')).rejects.toThrow('OPENAI_API_KEY 未設定');
      expect(mockCreate).not.toHaveBeenCalled();
    });
  });

  describe('embedBatch', () => {
    it('應在輸入為空陣列時直接回傳空陣列', async () => {
      const result = await service.embedBatch([]);

      expect(result).toEqual([]);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it('應一次送出整批文字並依序回傳向量', async () => {
      mockCreate.mockResolvedValue({ data: [{ embedding: [1] }, { embedding: [2] }] });

      const result = await service.embedBatch(['甲', '乙']);

      expect(result).toEqual([[1], [2]]);
      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(mockCreate).toHaveBeenCalledWith({
        model: 'text-embedding-3-small',
        input: ['甲', '乙'],
      });
    });

    it('應在批次失敗時改用逐筆模式', async () => {
      mockCreate
        .mockRejectedValueOnce(new Error('batch failed'))
        .mockResolvedValueOnce({ data: [{ embedding: [1] }] })
        .mockResolvedValueOnce({ data: [{ embedding: [2] }] });

      const result = await service.embedBatch(['甲', '乙']);

      expect(result).toEqual([[1], [2]]);
      expect(mockCreate).toHaveBeenCalledTimes(3);
      expect(mockCreate).toHaveBeenNthCalledWith(2, {
        model: 'text-embedding-3-small',
        input: '甲',
      });
    });
  });
});

import { artifactFiles } from '@/lib/artifact-storage';

const send = jest.fn();
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: (command: unknown) => send(command) })),
  PutObjectCommand: jest.fn(),
  CopyObjectCommand: jest.fn((input: unknown) => ({ input })),
  GetObjectCommand: jest.fn(),
  DeleteObjectsCommand: jest.fn((input: unknown) => ({ input })),
}));

beforeAll(() => {
  process.env.ARTIFACTS_S3_BUCKET = 'bucket';
  process.env.ARTIFACTS_S3_ENDPOINT = 'https://s3.example.test';
  process.env.ARTIFACTS_S3_ACCESS_KEY_ID = 'key';
  process.env.ARTIFACTS_S3_SECRET_ACCESS_KEY = 'secret';
  process.env.ARTIFACTS_PUBLIC_URL = 'https://files.example.test';
});
beforeEach(() => send.mockReset());

describe('artifactFiles.remove', () => {
  it('does nothing for no keys', async () => {
    await artifactFiles.remove([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('removes the keys in one request', async () => {
    send.mockResolvedValue({});
    await artifactFiles.remove(['a', 'b']);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].input.Delete.Objects).toEqual([{ Key: 'a' }, { Key: 'b' }]);
  });

  it('fails when the bucket answers 200 but could not remove some of them, so the caller tries again', async () => {
    send.mockResolvedValue({ Errors: [{ Key: 'b', Code: 'InternalError' }] });
    await expect(artifactFiles.remove(['a', 'b'])).rejects.toThrow(/would not remove 1 file/);
  });
});

it('publishes staged pictures only to an absent destination without changing ordinary copies', async () => {
  await artifactFiles.copy('stage', 'card', { ifAbsent: true });
  expect(send.mock.calls[0][0].input).toEqual({ Bucket: 'bucket', CopySource: 'bucket/stage', Key: 'card', IfNoneMatch: '*' });
  await artifactFiles.copy('old', 'new');
  expect(send.mock.calls[1][0].input).toEqual({ Bucket: 'bucket', CopySource: 'bucket/old', Key: 'new' });
});

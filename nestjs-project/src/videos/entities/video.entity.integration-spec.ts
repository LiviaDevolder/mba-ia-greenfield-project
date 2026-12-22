import { DataSource, QueryFailedError, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { VideoStatus } from '../video-status.enum';
import { Video } from './video.entity';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let channel: Channel;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource
      .getRepository(User)
      .save({ email: 'video_owner@example.com', password: 'hashed' });
    channel = await dataSource.getRepository(Channel).save({
      name: 'owner',
      nickname: 'owner',
      user_id: user.id,
    });
  });

  function newVideo(publicId: string, overrides: Partial<Video> = {}) {
    return videoRepository.create({
      public_id: publicId,
      channel_id: channel.id,
      title: 'My video',
      original_filename: 'my video.mp4',
      content_type: 'video/mp4',
      size_bytes: 10 * 1024 ** 3,
      part_size_bytes: 100 * 1024 ** 2,
      storage_key: `videos/${publicId}/original.mp4`,
      ...overrides,
    });
  }

  it('should persist a draft video linked to its channel with defaults', async () => {
    const saved = await videoRepository.save(newVideo('abcdefghijk'));

    const found = await videoRepository.findOneOrFail({
      where: { id: saved.id },
      relations: ['channel'],
    });
    expect(found.status).toBe(VideoStatus.DRAFT);
    expect(found.channel.id).toBe(channel.id);
    expect(found.thumbnail_key).toBeNull();
    expect(found.duration_seconds).toBeNull();
  });

  it('should round-trip a 10 GiB size as a number and a fractional duration', async () => {
    const saved = await videoRepository.save(
      newVideo('abcdefghijl', { duration_seconds: 12.345 }),
    );
    const found = await videoRepository.findOneByOrFail({ id: saved.id });
    expect(found.size_bytes).toBe(10_737_418_240);
    expect(found.duration_seconds).toBe(12.345);
  });

  it('should reject a duplicate public_id', async () => {
    await videoRepository.save(newVideo('samepublicid'.slice(0, 11)));
    await expect(
      videoRepository.save(newVideo('samepublicid'.slice(0, 11))),
    ).rejects.toBeInstanceOf(QueryFailedError);
  });

  it('should reject a video without an existing channel', async () => {
    await expect(
      videoRepository.save(
        newVideo('nochannel01', {
          channel_id: '00000000-0000-0000-0000-000000000000',
        }),
      ),
    ).rejects.toBeInstanceOf(QueryFailedError);
  });
});

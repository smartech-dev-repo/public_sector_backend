import {
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  CandidateProblem,
  FACE_VERIFICATION_PROVIDER,
  FaceEngineUnavailableError,
  FaceVerificationProvider,
  ReferenceProblem,
} from './face-verification-provider.interface';
import { FaceMatchSettingsService } from './face-match-settings.service';

export type IdentityPhoto = 'bvn' | 'nin';

/** Why one ID photo didn't pass. NOT_PROVIDED: the identity provider gave no NIN photo. */
export type FaceMatchProblem = 'BELOW_MINIMUM' | 'NOT_PROVIDED' | ReferenceProblem;

/**
 * The NIN photo must be compared. The BVN photo is compared when the identity provider gave one
 * (Dojah does, Adhere's BVN lookup doesn't); without it, the NIN photo decides alone.
 */
const REQUIRED_PHOTOS: readonly IdentityPhoto[] = ['nin'];

export type FaceMatchOutcome =
  /** Comparison is switched off; the photo isn't judged. */
  | { checked: false }
  | {
      checked: true;
      minimumScore: number;
      /** 0..1 per ID photo; null when that photo couldn't be compared or wasn't provided. */
      scores: Record<IdentityPhoto, number | null>;
      passed: boolean;
      /** ID photos that didn't pass, and why. Empty when passed. */
      problems: Partial<Record<IdentityPhoto, FaceMatchProblem>>;
    };

const CANDIDATE_MESSAGES: Record<CandidateProblem, string> = {
  NO_FACE_IN_CANDIDATE:
    'No face was found in the photo. Take it facing the camera, in good light.',
  MULTIPLE_FACES_IN_CANDIDATE:
    'More than one face is in the photo. Only the client should be in it.',
  UNREADABLE_CANDIDATE: 'The photo could not be read. Use a JPEG or PNG image.',
};

/**
 * Decides whether a client's photo (live selfie, or the passport photo an agent or admin
 * uploaded) matches their BVN and NIN photos, using the back office's face match settings.
 */
@Injectable()
export class FaceMatchService {
  constructor(
    private readonly settings: FaceMatchSettingsService,
    @Inject(FACE_VERIFICATION_PROVIDER)
    private readonly provider: FaceVerificationProvider,
  ) {}

  /**
   * The ID photos are only loaded when comparison is switched on.
   *
   * Throws 422 when the photo itself is unusable (no face, several faces, not an image), so it
   * can be retaken, and 503 when the comparison couldn't run at all. A face that doesn't match,
   * or an ID photo that can't be compared, is an outcome (passed: false), not an error.
   */
  async verify(
    photo: Buffer,
    loadIdPhotos: () => Promise<Record<IdentityPhoto, Buffer | null>>,
  ): Promise<FaceMatchOutcome> {
    const { enabled, minimumScore } = await this.settings.get();
    if (!enabled) {
      return { checked: false };
    }

    const idPhotos = await loadIdPhotos();
    // Only the photos that exist are sent; an empty buffer (saved, then lost) is still compared, and fails.
    const references = Object.fromEntries(
      Object.entries(idPhotos).filter((entry): entry is [IdentityPhoto, Buffer] => entry[1] !== null),
    ) as Partial<Record<IdentityPhoto, Buffer>>;
    if (Object.keys(references).length === 0) {
      // No ID photo at all: nothing to compare against, so the client goes to manual review.
      return { checked: true, minimumScore, scores: { bvn: null, nin: null }, passed: false, problems: { nin: 'NOT_PROVIDED' } };
    }
    let comparison;
    try {
      comparison = await this.provider.compare(photo, references as Record<string, Buffer>);
    } catch (error) {
      if (error instanceof FaceEngineUnavailableError) {
        throw new ServiceUnavailableException(
          'Face comparison is temporarily unavailable. Try again shortly.',
        );
      }
      throw error;
    }
    if ('error' in comparison) {
      throw new UnprocessableEntityException(
        CANDIDATE_MESSAGES[comparison.error],
      );
    }

    const scores: Record<IdentityPhoto, number | null> = {
      bvn: null,
      nin: null,
    };
    const problems: Partial<Record<IdentityPhoto, FaceMatchProblem>> = {};
    for (const name of ['bvn', 'nin'] as const) {
      const result = comparison.results[name];
      if (!result) {
        if (REQUIRED_PHOTOS.includes(name)) problems[name] = 'NOT_PROVIDED';
        continue;
      }
      if ('error' in result) {
        problems[name] = result.error;
        continue;
      }
      scores[name] = result.score;
      // Compared as a whole percentage, the way the back office shows the score.
      if (Math.round(result.score * 100) < minimumScore) {
        problems[name] = 'BELOW_MINIMUM';
      }
    }
    return {
      checked: true,
      minimumScore,
      scores,
      passed: Object.keys(problems).length === 0,
      problems,
    };
  }
}

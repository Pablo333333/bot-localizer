import { Body, Controller, Logger, Post, UseGuards } from '@nestjs/common';
import { SheetsService } from './sheets.service';
import { WordpressService } from '../wordpress/wordpress.service';
import { ConfigService } from '@nestjs/config';
import { preferCallCad } from '../wordpress/call-cad-priority';
import { isCadPublishable } from '../wordpress/property-mapper';
import { isOwnerConversationComplete } from '../nurturing/followup/call-outcome.classifier';
import { CommercialDescriptionService } from '../wordpress/commercial-description.service';
import { PropertyMediaService } from '../wordpress/property-media.service';
import { PropertyPublishEmailService } from '../notifications/property-publish-email.service';
import { NoAnswerFollowupService } from '../nurturing/followup/no-answer-followup.service';
import { resolveRetellLeadPhone } from '../nurturing/followup/retell-call-phone';
import {
  classifyRetellCall,
  extractSafeCallPropertyCad,
  extractSheetRowHintFromCall,
} from '../nurturing/followup/call-owner-classification';
import {
  PHASE3_TONI_PHONE_E164,
  isPhase3AllowedPhone,
} from '../nurturing/phase3-allowlist';
import { normalizeSiToken } from '../outbound/publicacion-autorizada';
import { buildInboundSpanishSummaryOverride } from '../retell/inbound-summary-language';
import { RetellWebhookGuard } from '../retell/retell-webhook.guard';
import {
  withWpCreateLock,
  wpCreateLockKey,
} from '../wordpress/wp-create-lock';
import { readWpPostIdFromSheetRow } from '../wordpress/sheet-row-mapper';

@Controller('webhooks')
@UseGuards(RetellWebhookGuard)
export class SheetsController {
  private readonly logger = new Logger(SheetsController.name);

  constructor(
    private readonly sheetsService: SheetsService,
    private readonly wordpressService: WordpressService,
    private readonly propertyMedia: PropertyMediaService,
    private readonly configService: ConfigService,
    private readonly propertyPublishEmail: PropertyPublishEmailService,
    private readonly noAnswerFollowup: NoAnswerFollowupService,
    private readonly commercialDescription: CommercialDescriptionService,
  ) {
    this.verifyDocAccess();
  }

  private verifyDocAccess(): void {
    const doc = this.sheetsService.getDoc();
    this.logger.log(
      `[verifyDocAccess] Documento accesible desde el controlador: ${doc?.title ?? 'aún no cargado'}`,
    );
  }

  @Post('retell')
  async handleRetellWebhook(
    @Body() body: Record<string, any>,
  ): Promise<Record<string, unknown> | void> {
    this.logger.log('Cuerpo del webhook recibido:');
    console.log(JSON.stringify(body, null, 2));

    const INBOUND_AGENT_ID = this.configService.get<string>(
      'RETELL_INBOUND_AGENT_ID',
    );
    const eventType = body.event_type || body.event;
    const previewCall = (body.call || body) as Record<string, any>;
    const previewPhone = resolveRetellLeadPhone(previewCall, body, {
      inboundAgentId: INBOUND_AGENT_ID,
    });
    this.logger.log(
      `[FASE3][WEBHOOK] recibido event=${eventType || '?'} ` +
        `call=${previewCall.call_id || body.call_id || '?'} ` +
        `agent=${previewCall.agent_id || body.agent_id || '?'} ` +
        `phone=${previewPhone || '?'} ` +
        `reason=${previewCall.disconnection_reason || previewCall.call_status || '?'}`,
    );
    const inboundSetup =
      eventType === 'call_inbound' || (body.call_inbound && !body.call);

    if (inboundSetup) {
      this.logger.log(
        '[Retell inbound] call_inbound → override de call_summary en español (es-ES).',
      );
      return buildInboundSpanishSummaryOverride();
    }

    // call_analyzed: flujo completo (CAD + WP + nurturing).
    // call_ended: nurturing temprano si no-contesta/busy/hangup (Retell a veces tarda el analyzed).
    if (eventType !== 'call_analyzed' && eventType !== 'call_ended') {
      this.logger.log(
        `Ignorando evento de tipo: ${eventType}. Se procesan 'call_inbound', 'call_analyzed' y 'call_ended'.`,
      );
      return;
    }

    const callData = (body.call || body) as any;
    const agentId =
      callData.agent_id ||
      callData.agentId ||
      body.agent_id ||
      body.call?.agent_id;
    const callId = callData.call_id || body.call_id;
    const isInboundCall =
      (Boolean(INBOUND_AGENT_ID) && agentId === INBOUND_AGENT_ID) ||
      String(callData.direction || '').toLowerCase().trim() === 'inbound';
    const leadPhone = resolveRetellLeadPhone(callData, body, {
      isInboundCall,
      inboundAgentId: INBOUND_AGENT_ID,
    });

    const TARGET_AGENT_ID =
      this.configService.getOrThrow<string>('RETELL_OUTBOUND_AGENT_ID');
    const FOLLOWUP_AGENT_ID =
      this.configService.get<string>('RETELL_AGENT_ID_FOLLOWUP') ||
      'agent_25c341a3bcc06e505b5ed2850c';

    const agentMatch =
      agentId === TARGET_AGENT_ID ||
      agentId === INBOUND_AGENT_ID ||
      agentId === FOLLOWUP_AGENT_ID;

    /** Fase 3 solo Toni: nurturing aunque agent_id no matchee (llamada manual). */
    const phase3Toni =
      Boolean(leadPhone) &&
      isPhase3AllowedPhone(
        leadPhone,
        this.configService.get('NURTURING_PHASE3_PHONE_ALLOWLIST'),
      );

    if (!agentMatch && !phase3Toni) {
      this.logger.warn(
        `[WEBHOOK_GATE] SKIP agent_mismatch agent=${agentId} phone=${leadPhone || '(vacío)'} ` +
          `outbound=${TARGET_AGENT_ID} followup=${FOLLOWUP_AGENT_ID} inbound=${INBOUND_AGENT_ID || 'n/a'} ` +
          `→ sin nurturing / sin enroll BullMQ.`,
      );
      return;
    }

    if (!agentMatch && phase3Toni) {
      this.logger.warn(
        `[WEBHOOK_GATE] agent_mismatch PERO Fase3 Toni phone=${leadPhone} ` +
          `agent=${agentId} — nurturing permitido (allowlist ${PHASE3_TONI_PHONE_E164}).`,
      );
    }

    const shouldNurture =
      agentId === TARGET_AGENT_ID ||
      agentId === FOLLOWUP_AGENT_ID ||
      isInboundCall ||
      phase3Toni;

    // Nurturing en call_ended y call_analyzed (idempotente por call_id).
    // En llamadas inbound solo se aplica clasificación unificada (sin enrollar reintentos outbound).
    if (shouldNurture) {
      try {
        if (!callData.agent_id && agentId) {
          callData.agent_id = agentId;
        }
        if (
          !isInboundCall &&
          phase3Toni &&
          callData.agent_id !== TARGET_AGENT_ID &&
          callData.agent_id !== FOLLOWUP_AGENT_ID
        ) {
          callData.agent_id = TARGET_AGENT_ID;
        }
        if (!callData.to_number && leadPhone) {
          callData.to_number = leadPhone;
        }

        this.logger.log(
          `[WEBHOOK_GATE] nurturing START event=${eventType} inbound=${isInboundCall} call=${callId} ` +
            `agent=${callData.agent_id} phone=${leadPhone} reason=${callData.disconnection_reason || callData.call_status || '?'}`,
        );

        const followup =
          await this.noAnswerFollowup.handleOutboundCallAnalyzed(callData, {
            eventType: String(eventType),
            isInboundCall,
          });
        this.logger.log(
          `[WEBHOOK_GATE] nurturing DONE event=${eventType} phase=${followup.phase} outcome=${followup.outcome} ` +
            `wa=${followup.whatsappSent} sms=${followup.smsSent} enroll=${followup.enrolled} ` +
            `ilocalizable=${followup.markedIlocalizable} lead=${followup.leadId}`,
        );
      } catch (followErr: any) {
        this.logger.error(
          `[WEBHOOK_GATE] nurturing ERROR: ${followErr.message}`,
          followErr.stack,
        );
      }
    } else {
      this.logger.log(
        `[WEBHOOK_GATE] nurturing omitted (inbound-only agent=${agentId})`,
      );
    }

    // Sheets / WordPress solo con análisis completo
    if (eventType !== 'call_analyzed') {
      this.logger.log(
        `Evento ${eventType} — nurturing aplicado; se omite sync Sheets/WP hasta call_analyzed.`,
      );
      return;
    }

    const callClass = classifyRetellCall(callData);
    const cad = extractSafeCallPropertyCad(callData, callClass);
    const hintRowNumber = extractSheetRowHintFromCall(callData);
    const callSummary = callData.call_analysis?.call_summary || '';

    this.logger.log(
      `[IA Data Extraction] call=${callId} clasificacion=${callClass.classification} hadConv=${callClass.hadConversation} rowHint=${hintRowNumber ?? '-'} motive="${callClass.motive}" campos=${Object.keys(cad).join(', ') || '(ninguno)'}`,
    );

    const conversationComplete =
      isOwnerConversationComplete(callData) &&
      callClass.classification === 'DISPONIBLE';
    if (!conversationComplete) {
      this.logger.log(
        `Call ${callId}: conversación no apta para publicación WP (clasificacion=${callClass.classification} call_successful=${String(callData.call_analysis?.call_successful)} reason=${String(callData.disconnection_reason || callData.disconnect_reason || '')}).`,
      );
    }

    try {
      let publicadoWordpress: string | undefined;
      let wpPostId: number | string | undefined;

      const phoneCalled = leadPhone || callData.to_number || '';
      if (!phoneCalled) {
        this.logger.warn(
          `[Webhook] Call ${callId}: teléfono del contacto vacío; no se puede localizar la fila en Sheets.`,
        );
        return;
      }

      this.logger.log(
        `[Webhook] Escritura Sheets ANTES de WP — buscando fila por teléfono=${phoneCalled} rowHint=${hintRowNumber ?? '-'}`,
      );

      const sheetWrite = await this.sheetsService.writeCallPropertyUpdates(
        phoneCalled,
        cad,
        hintRowNumber,
      );
      if (!sheetWrite.found) {
        this.logger.warn(
          `[Webhook] Call ${callId}: no hay fila en Localizados para ${phoneCalled}. No se publica WP para no perder el dato en un refresh posterior.`,
        );
        return;
      }

      const mergedCad = preferCallCad(sheetWrite.sheetCad, cad);
      if (callData.call_analysis) {
        callData.call_analysis.custom_analysis_data = mergedCad;
      }

      const isAvailable =
        callClass.classification === 'DISPONIBLE' && isCadPublishable(mergedCad);
      this.logger.log(
        `Procesando webhook para Agent ID: ${agentId}. Clasificación: ${callClass.classification}, Conversación completa: ${conversationComplete}, Disponible: ${isAvailable} (Valor: ${mergedCad.disponibilidad || cad?.disponibilidad})`,
      );

      let commercialContent: string | undefined;
      if (conversationComplete && isAvailable) {
        commercialContent = await this.commercialDescription.resolve(
          mergedCad,
          callSummary,
        );
        mergedCad.descripcion_propietario = commercialContent;

        if (sheetWrite.sheet && sheetWrite.row) {
          await this.sheetsService.writePropertyDescription({
            sourceSheet: sheetWrite.sheet,
            sourceRow: sheetWrite.row,
            content: commercialContent,
          });
        }
      }

      const publicacionAutorizadaRaw =
        sheetWrite.updates['Publicacion Autorizada?'] ||
        sheetWrite.updates['Publicación Autorizada?'] ||
        mergedCad.publicacion_autorizada;
      const publicacionAutorizadaSi =
        normalizeSiToken(publicacionAutorizadaRaw) === 'SI';

      if (conversationComplete && isAvailable && !publicacionAutorizadaSi) {
        this.logger.log(
          `[Webhook] Call ${callId}: Publicación Autorizada? no es SI ("${String(publicacionAutorizadaRaw ?? '').trim() || 'vacío'}") — no se crea/publica en WordPress.`,
        );
      }

      if (conversationComplete && isAvailable && publicacionAutorizadaSi) {
        try {
          this.logger.log(
            'Iniciando flujo WordPress (Publicación Autorizada?=SI, Sheet ya actualizado)...',
          );
          const lockKey = wpCreateLockKey({
            callId,
            phone: phoneCalled,
            rowNumber: sheetWrite.row?.rowNumber,
          });
          const wpResult = await withWpCreateLock(lockKey, async () => {
            // Releer ID_WP bajo lock: el cron Reviewed puede haber creado ya el post.
            const fresh = await this.sheetsService.findLocalizadosRowByPhone(
              phoneCalled,
              sheetWrite.rowNumber ?? hintRowNumber,
            );
            const existingPostId =
              (fresh ? readWpPostIdFromSheetRow(fresh.row) : undefined) ??
              sheetWrite.wpPostId ??
              undefined;

            if (existingPostId) {
              const brief =
                await this.wordpressService.getEstatePropertyBrief(
                  existingPostId,
                );
              const protect = !['false', '0', 'no', 'off'].includes(
                String(
                  this.configService.get('WP_SYNC_PROTECT_PUBLISHED') ?? 'true',
                )
                  .trim()
                  .toLowerCase(),
              );
              if (protect && brief?.status === 'publish') {
                this.logger.warn(
                  `Webhook Retell: post ${existingPostId} ya publicado — no se sobrescribe WP (Sheet sí se actualizó). Usa Forzar sync WP=SI o ?force=1.`,
                );
                return { publicado: 'SI' as const, postId: existingPostId };
              }
              const media =
                await this.propertyMedia.resolveAndUploadPropertyMedia(
                  mergedCad,
                  callId,
                  { postId: existingPostId },
                );
              const upserted =
                await this.wordpressService.upsertPropertyFromCallData(
                  callData,
                  {
                    postId: existingPostId,
                    featuredMediaId: media.featuredMediaId,
                    galleryMediaIds: media.galleryMediaIds,
                    commercialContent,
                    preserveStatus: brief?.status === 'publish',
                    status:
                      this.configService.get<string>(
                        'WP_REVIEWED_POST_STATUS',
                      ) ||
                      this.configService.get<string>('WP_POST_STATUS') ||
                      'pending',
                  },
                );
              if (!upserted?.id) {
                this.logger.warn(
                  `[Webhook] Call ${callId}: WordPress no actualizó el post ${existingPostId}. Se sigue con Sheets y el seguimiento.`,
                );
                return { publicado: 'NO' as const, postId: undefined };
              }
              if (media.galleryMediaIds.length > 0) {
                await this.propertyMedia.attachGalleryToProperty(
                  upserted.id,
                  media.galleryMediaIds,
                );
              }
              return { publicado: 'SI' as const, postId: upserted.id };
            }

            const media =
              await this.propertyMedia.resolveAndUploadPropertyMedia(
                mergedCad,
                callId,
              );
            const upserted =
              await this.wordpressService.upsertPropertyFromCallData(
                callData,
                {
                  featuredMediaId: media.featuredMediaId,
                  galleryMediaIds: media.galleryMediaIds,
                  commercialContent,
                  status:
                    this.configService.get<string>(
                      'WP_REVIEWED_POST_STATUS',
                    ) ||
                    this.configService.get<string>('WP_POST_STATUS') ||
                    'pending',
                },
              );
            if (!upserted?.id) {
              this.logger.warn(
                `[Webhook] Call ${callId}: WordPress no creó la entrada. Se sigue con Sheets y el seguimiento.`,
              );
              return { publicado: 'NO' as const, postId: undefined };
            }
            if (media.galleryMediaIds.length > 0) {
              await this.propertyMedia.attachGalleryToProperty(
                upserted.id,
                media.galleryMediaIds,
              );
            }
            // Write-back ID_WP dentro del lock para que el cron no cree otro.
            if (sheetWrite.sheet && sheetWrite.row?.rowNumber) {
              try {
                await this.sheetsService.writeWpPostIdColumnD(
                  sheetWrite.sheet,
                  sheetWrite.row.rowNumber,
                  upserted.id,
                );
              } catch (err) {
                const message =
                  err instanceof Error ? err.message : String(err);
                this.logger.warn(
                  `[Webhook] Call ${callId}: no se pudo escribir ID_WP temprano: ${message}`,
                );
              }
            }
            return { publicado: 'SI' as const, postId: upserted.id };
          });

          publicadoWordpress = wpResult.publicado;
          wpPostId = wpResult.postId;

          const propertyTitle = `Inmueble ${wpPostId}`;
          const propertyUrl = wpPostId
            ? `${this.configService.get('WP_URL')?.replace(/\/$/, '')}/?p=${wpPostId}`
            : undefined;

          const notifyTo =
            mergedCad?.email_avisos ||
            mergedCad?.email_propietario_gestor ||
            mergedCad?.email ||
            this.configService.get<string>('PROPERTY_PUBLISH_NOTIFY_TO') ||
            'somos@localicer.com';

          if (propertyUrl && wpPostId) {
            await this.propertyPublishEmail.sendPropertyPublishedEmail({
              to: String(notifyTo),
              propertyTitle,
              propertyUrl,
              callId,
            });
          }
        } catch (wpError: unknown) {
          const message =
            wpError instanceof Error ? wpError.message : String(wpError);
          this.logger.warn(
            `[Webhook] WordPress omitido en call ${callId}: ${message}. Sheets y el seguimiento siguen.`,
          );
          publicadoWordpress = 'NO';
        }
      } else {
        this.logger.log(
          `No se cumple el criterio para WordPress (Conversación completa: ${conversationComplete}, Disponible: ${isAvailable}). Sheet ya tiene el dato de la llamada.`,
        );
      }

      this.logger.log(
        'Escribiendo tracking de llamada en Google Sheets...',
      );
      await this.sheetsService.updateRowByPhone(
        phoneCalled,
        callData,
        publicadoWordpress,
        wpPostId,
        sheetWrite.rowNumber ?? hintRowNumber,
        cad,
      );
    } catch (error: any) {
      const destNum = leadPhone || callData.to_number || 'unknown';
      this.logger.error(
        `[Webhook Error] Call ${callId} to ${destNum}: ${error.message}`,
        error.stack,
      );
    }
  }
}

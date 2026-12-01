import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { GoogleSpreadsheet, GoogleSpreadsheetWorksheet } from 'google-spreadsheet';
import { JWT } from 'google-auth-library';
import * as fs from 'fs';
import * as path from 'path';
import {
  a1ForHeader,
  filterTrackingFields,
} from './sheets-tracking';
import {
  buildCadPropertyUpdates,
  SHEET_FORCE_CLEAR,
  shouldWriteCell,
} from './sheets-cad-updates';
import {
  WP_PUBLISH_CONTACTED_VALUE,
  buildWpPublishWritebackFields,
} from './wp-publish-writeback';
import {
  readWpPostIdFromSheetRow,
  sheetRowToCad,
} from '../wordpress/sheet-row-mapper';
import type { RetellCad } from '../wordpress/property-mapper';
import {
  isolatedRowsFromGridPage,
  parseA1RangeRows,
  SHEET_COL_DESCRIPCION,
  sheetReadColumnCount,
  sheetReadLastColumnLetter,
  type IsolatedSheetRow,
  type SheetGridRow,
} from './sheet-row-isolation';
import {
  findDisponibilidadHeader,
  findOperacionHeader,
  findTraspasoModalidadHeader,
  formatOperationCell,
  normalizeSheetHeader,
  parseDisponibilidadConfirmada,
  resolveTraspasoModalidad,
} from './sheet-operation-headers';
import {
  isAcceptedImageCellValue,
  isUrlImagenHeader,
} from './sheet-image-cell';
import {
  columnLetterHeader,
  descriptionHeadersIn,
  findRowByIdentity,
  identityHasKey,
  readSheetRowIdentity,
  resolveRowForCellUpdate,
  TRASMUTADOS_SHEET_TITLES,
} from './sheet-row-identity';
import { isOwnerConversationComplete } from '../nurturing/followup/call-outcome.classifier';

@Injectable()
export class SheetsService implements OnModuleInit {
  private readonly logger = new Logger(SheetsService.name);
  private doc: GoogleSpreadsheet;
  private readonly readCache = new Map<
    string,
    {
      expiresAt: number;
      value: {
        sheet: GoogleSpreadsheetWorksheet;
        rows: IsolatedSheetRow[];
      };
    }
  >();
  private readonly readInFlight = new Map<
    string,
    Promise<{
      sheet: GoogleSpreadsheetWorksheet;
      rows: IsolatedSheetRow[];
    }>
  >();

  private resolveReadCacheTtlMs(): number {
    const raw = Number(process.env.SHEETS_READ_CACHE_TTL_MS ?? 45_000);
    if (!Number.isFinite(raw) || raw < 0) return 45_000;
    return Math.min(raw, 300_000);
  }

  invalidateReadCache(sheetName?: string): void {
    if (!sheetName) {
      this.readCache.clear();
      return;
    }
    this.readCache.delete(sheetName);
  }

  async onModuleInit(): Promise<void> {
    await this.reinitialize();
  }

  /**
   * Vuelve a firmar el JWT y recarga el documento.
   * Un invalid_grant o un 401 a mitad del día no deja el lote mudo hasta el redeploy.
   */
  async reinitialize(): Promise<void> {
    let credentials: { client_email?: string; private_key?: string } | undefined;

    if (process.env.GOOGLE_CREDENTIALS_JSON) {
      try {
        credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS_JSON);
        this.logger.log(
          'Sheets Service: Usando credenciales desde variable de entorno',
        );
      } catch {
        this.logger.error(
          'Error al parsear GOOGLE_CREDENTIALS_JSON, usando fallback de archivo',
        );
      }
    }

    if (!credentials) {
      const credentialsPath = path.join(
        process.cwd(),
        'google-credentials.json',
      );
      credentials = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
      this.logger.log('Sheets Service: Usando credenciales desde archivo físico');
    }

    if (!credentials?.client_email || !credentials.private_key) {
      throw new Error('Credenciales de Google Sheets no disponibles');
    }

    const auth = new JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      scopes: [
        'https://www.googleapis.com/auth/spreadsheets',
        'https://www.googleapis.com/auth/drive.readonly',
      ],
    });

    const spreadsheetId = process.env.SPREADSHEET_ID;
    if (!spreadsheetId) {
      throw new Error('SPREADSHEET_ID no está definido en las variables de entorno');
    }

    this.doc = new GoogleSpreadsheet(spreadsheetId, auth);
    await this.doc.loadInfo();

    const firstSheet = this.doc.sheetsByIndex[0];
    this.logger.log(
      `¡Conexión exitosa! Leyendo la hoja: ${firstSheet.title}`,
    );
  }

  getDoc(): GoogleSpreadsheet {
    return this.doc;
  }

  /**
   * Lee cada fila con su número real de la hoja (includeGridData).
   * values.get / getRows() omiten filas vacías y desplazan el índice:
   * la descripción de la fila 488 puede acabar escrita en la 452.
   */
  async getAllRows(
    sheetNameOrSheet: string | GoogleSpreadsheetWorksheet,
    options?: { pageSize?: number; forceRefresh?: boolean },
  ): Promise<{
    sheet: GoogleSpreadsheetWorksheet;
    rows: IsolatedSheetRow[];
  }> {
    const cacheKey =
      typeof sheetNameOrSheet === 'string'
        ? sheetNameOrSheet
        : sheetNameOrSheet.title;
    const ttlMs = this.resolveReadCacheTtlMs();

    if (!options?.forceRefresh && ttlMs > 0 && cacheKey) {
      const cached = this.readCache.get(cacheKey);
      if (cached && Date.now() < cached.expiresAt) {
        return cached.value;
      }
      const pending = this.readInFlight.get(cacheKey);
      if (pending) {
        return pending;
      }
    }

    const loader = this.fetchAllRowsUncached(sheetNameOrSheet, options);
    if (!options?.forceRefresh && ttlMs > 0 && cacheKey) {
      this.readInFlight.set(cacheKey, loader);
    }
    try {
      const value = await loader;
      if (ttlMs > 0 && cacheKey) {
        this.readCache.set(cacheKey, {
          expiresAt: Date.now() + ttlMs,
          value,
        });
      }
      return value;
    } finally {
      if (cacheKey) {
        this.readInFlight.delete(cacheKey);
      }
    }
  }

  private async fetchAllRowsUncached(
    sheetNameOrSheet: string | GoogleSpreadsheetWorksheet,
    options?: { pageSize?: number },
  ): Promise<{
    sheet: GoogleSpreadsheetWorksheet;
    rows: IsolatedSheetRow[];
  }> {
    const pageSize = Math.max(50, options?.pageSize ?? 200);

    await this.doc.loadInfo();

    const sheet =
      typeof sheetNameOrSheet === 'string'
        ? this.doc.sheetsByTitle[sheetNameOrSheet] || this.doc.sheetsByIndex[0]
        : sheetNameOrSheet;

    if (!sheet) {
      throw new Error(
        `Hoja no encontrada: ${
          typeof sheetNameOrSheet === 'string' ? sheetNameOrSheet : '(objeto)'
        }`,
      );
    }

    await sheet.loadHeaderRow();
    const headers = [...(sheet.headerValues || [])];
    const columnCount = sheetReadColumnCount(headers.length);
    const lastLetter = sheetReadLastColumnLetter(headers.length);

    const probe = await this.withSheetsReadRetry(
      `probe ${sheet.title}`,
      async () =>
        (await (
          await this.doc.sheetsApi.get(
            `values/${sheet.encodedA1SheetName}!A1:${lastLetter}`,
          )
        ).json()) as { range?: string },
    );

    const bounds = parseA1RangeRows(probe.range);
    const endRow = Math.max(bounds?.end ?? 1, 1);
    this.logger.log(
      `[getAllRows] "${sheet.title}" rango=${probe.range || '-'} columnas=${columnCount} (${lastLetter}) → páginas de ${pageSize}`,
    );

    const allRows: IsolatedSheetRow[] = [];
    for (let start = 2; start <= endRow; start += pageSize) {
      const end = Math.min(endRow, start + pageSize - 1);
      const range = `${sheet.a1SheetName}!A${start}:${lastLetter}${end}`;
      const grid = await this.withSheetsReadRetry(
        `grid ${sheet.title} A${start}:${lastLetter}${end}`,
        async () =>
          (await (
            await this.doc.sheetsApi.get('', {
              searchParams: {
                includeGridData: 'true',
                ranges: range,
                fields:
                  'sheets.data(startRow,rowData(values(formattedValue,hyperlink,textFormatRuns,userEnteredValue,effectiveValue)))',
              },
            })
          ).json()) as {
            sheets?: Array<{
              data?: Array<{
                startRow?: number;
                rowData?: Array<{ values?: unknown[] } | null>;
              }>;
            }>;
          },
      );

      const block = grid.sheets?.[0]?.data?.[0];
      const startRowIndex0 = block?.startRow ?? start - 1;
      if (startRowIndex0 !== start - 1) {
        this.logger.warn(
          `[getAllRows] "${sheet.title}" página A${start}: startRow API=${startRowIndex0} esperado=${start - 1}. Se usa el índice de la API para no mezclar filas.`,
        );
      }
      const page = isolatedRowsFromGridPage({
        startRowIndex0,
        headers,
        rowData: block?.rowData as SheetGridRow[] | undefined,
        columnCount,
      });
      allRows.push(...page);
    }

    const lastRowNumber =
      allRows.length > 0 ? allRows[allRows.length - 1].rowNumber : 1;
    this.logger.log(
      `[getAllRows] "${sheet.title}" total filas con datos=${allRows.length} (última sheet row=${lastRowNumber})`,
    );

    return { sheet, rows: allRows };
  }

  private async withSheetsReadRetry<T>(
    label: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const delays = [500, 1500, 3000];
    let lastError: unknown;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        const retryable =
          /timeout|timed out|etimedout|econnreset|socket|429|500|502|503|504|rate|quota/i.test(
            msg,
          );
        if (!retryable || attempt === delays.length) {
          throw err;
        }
        const waitMs = delays[attempt];
        this.logger.warn(
          `[SheetsReadRetry] ${label} intento ${attempt + 1} falló (${msg}); reintentando en ${waitMs}ms`,
        );
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
    throw lastError;
  }

  private normalizePhoneDigits(p: unknown): string {
    return String(p || '').replace(/\D/g, '').replace(/^(?:34)+/, '');
  }

  async findLocalizadosRowByPhone(
    phoneCalled: string,
    hintRowNumber?: number | null,
  ): Promise<{
    sheet: GoogleSpreadsheetWorksheet;
    row: IsolatedSheetRow;
  } | null> {
    const { sheet, rows } = await this.getAllRows('Localizados');
    const target = this.normalizePhoneDigits(phoneCalled);
    if (!target) return null;

    const phoneMatches = (r: IsolatedSheetRow): boolean => {
      const tels = [
        r.get('Telefono1'),
        r.get('Telefono2'),
        r.get('Telefono3'),
        r.get('Teléfono contacto1'),
        r.get('Teléfono contacto 1'),
      ].map((v) => this.normalizePhoneDigits(v));
      return tels.includes(target);
    };

    if (hintRowNumber != null && hintRowNumber >= 2) {
      const hinted = rows.find((r) => r.rowNumber === hintRowNumber);
      if (hinted && phoneMatches(hinted)) {
        return { sheet, row: hinted };
      }
    }

    const row = rows.find(phoneMatches);
    if (!row) return null;
    return { sheet, row };
  }

  async findLocalizadosRowByWpPostId(postId: number): Promise<{
    sheet: GoogleSpreadsheetWorksheet;
    row: IsolatedSheetRow;
  } | null> {
    const { sheet, rows } = await this.getAllRows('Localizados');
    const row = rows.find((r) => readWpPostIdFromSheetRow(r) === postId);
    if (!row) return null;
    return { sheet, row };
  }

  /**
   * Escribe YA las celdas de inmueble corregidas en la llamada (antes de WP).
   * El dato no vacío de Retell sustituye al valor inicial del Sheet.
   */
  async writeCallPropertyUpdates(
    phoneCalled: string,
    cad: RetellCad | undefined,
    hintRowNumber?: number | null,
  ): Promise<{
    found: boolean;
    sheet?: GoogleSpreadsheetWorksheet;
    row?: IsolatedSheetRow;
    rowNumber?: number;
    wpPostId?: number;
    sheetCad: RetellCad;
    updates: Record<string, string>;
  }> {
    const located = await this.findLocalizadosRowByPhone(
      phoneCalled,
      hintRowNumber,
    );
    if (!located) {
      return { found: false, sheetCad: {}, updates: {} };
    }

    const { sheet, row } = located;
    const sheetCad = sheetRowToCad(row, sheet.headerValues || []);
    const updates = buildCadPropertyUpdates(
      cad,
      (header) => row.get(header),
      sheet.headerValues || [],
    );

    if (Object.keys(updates).length > 0) {
      await this.updateSpecificCells(sheet, row.rowNumber, updates, row);
    }

    this.logger.log(
      `[writeCallPropertyUpdates] Fila ${row.rowNumber} tel=${phoneCalled} ${Object.keys(updates).length} celdas: ${Object.keys(updates).join(', ') || '(sin cambios)'}`,
    );

    return {
      found: true,
      sheet,
      row,
      rowNumber: row.rowNumber,
      wpPostId: readWpPostIdFromSheetRow(row),
      sheetCad,
      updates,
    };
  }

  async addLead(data: {
    from: string;
    entities: any;
    state: string;
    summary?: string;
  }): Promise<void> {
    const sheet: GoogleSpreadsheetWorksheet = this.doc.sheetsByTitle['Localizados'] || this.doc.sheetsByIndex[0];
    await sheet.loadHeaderRow();

    const knownHeaders = new Set(sheet.headerValues);

    const mapping: Record<string, string> = {
      'Llamado por':               'Localisto (Lead Inbound)',
      'Teléfono contacto1':        data.from,
      'Nombre contacto1':          data.entities.nombre_usuario || '',
      'Tipo de inmueble':          data.entities.tipo_negocio || '',
      'Municipio':                 data.entities.ubicacion || '',
      'Precio ALQUILER/mes':       data.entities.presupuesto_max?.toString() || '',
      'Estado':                    data.state,
      'Información adicional':     data.summary || '',
    };
    this.assignOperationColumns(
      mapping,
      sheet.headerValues || [],
      data.entities.operacion,
    );

    const rowValue: Record<string, string> = {};
    for (const [column, value] of Object.entries(mapping)) {
      if (knownHeaders.has(column)) {
        rowValue[column] = value;
      }
    }

    await sheet.addRow(rowValue as any);
    this.logger.log(`Lead de ${data.from} registrado correctamente en Sheets.`);
  }

  async addRow(data: RetellPayload, publicadoWP: string = 'NO'): Promise<void> {
    const sheet: GoogleSpreadsheetWorksheet = this.doc.sheetsByTitle['Localizados'] || this.doc.sheetsByIndex[0];
    await sheet.loadHeaderRow();

    const knownHeaders = new Set(sheet.headerValues);
    const cad = data.call_analysis?.custom_analysis_data;

    // Función auxiliar para sanitizar valores
    const sanitize = (v: any, cleanSymbols: boolean = false) => {
      if (v === undefined || v === null) return '';
      let s = String(v).trim();
      const lowerS = s.toLowerCase();
      if (lowerS === 'no especificado' || lowerS === 'unknown' || lowerS === 'undefined' || lowerS === 'null') {
        return '';
      }
      if (cleanSymbols) {
        // Limpiar símbolos de moneda y unidades para campos numéricos
        s = s.replace(/[€$m²\s]/g, '').replace(',', '.');
      }
      return s;
    };

    const val = (v: any, fallback: string = '', cleanSymbols: boolean = false) => {
      const s = sanitize(v, cleanSymbols);
      return s !== '' ? s : fallback;
    };

    // Funciones de validación de negocio
    const forceYesNo = (v: any) => {
      const s = String(v || '').toUpperCase().trim();
      return ['SI', 'SÍ', 'TRUE', '1', 'YES'].includes(s) ? 'SI' : 'NO';
    };

    const forceEstado = (v: any) => {
      const options = ['En construcción', 'Nuevo', 'Reformado', 'Buen estado', 'Buena conservación', 'Segunda mano - por Reformar'];
      const s = String(v || '').trim();
      const found = options.find(opt => opt.toLowerCase() === s.toLowerCase());
      return found || 'Buen estado'; // Valor por defecto
    };

    const forceCertificacion = (v: any) => {
      const options = ['No consta', 'Exento', 'En tramite', 'A', 'B', 'C', 'D', 'F', 'G'];
      const s = String(v || '').trim().toUpperCase();
      const found = options.find(opt => opt.toUpperCase() === s);
      if (found) return found;
      if (s === 'A' || s === 'B' || s === 'C' || s === 'D' || s === 'F' || s === 'G') return s;
      return 'No consta'; // Valor por defecto
    };

    const forcePublicadoPopalicer = (v: any) => {
      const options = ['Si', 'No', 'No en este momento', 'Posiblemente en un futuro', 'No estoy seguro ahora'];
      const s = String(v || '').trim();
      const found = options.find(opt => opt.toLowerCase() === s.toLowerCase());
      return found || 'No'; // Valor por defecto
    };

    const mapping: Record<string, string> = {
      'Llamado por':               'Localisto (IA)',
      'Propietario contactado?':    data.call_analysis?.call_successful ? new Date().toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric' }) : 'NO',
      'Publicado Popalicer?':      forcePublicadoPopalicer(publicadoWP),
      'Tipo de inmueble':          val(cad?.tipo_inmueble),
      'Información adicional':     val(data.call_analysis?.call_summary || cad?.informacion_adicional),
      'Superficie Total':          val(cad?.superficie_total, '', true),
      'Superficie util':           val(cad?.superficie_util, '', true),
      'Negocio anterior':          val(cad?.negocio_anterior),
      'Estado':                    forceEstado(cad?.estado),
      'Año de construcción':       val(cad?.anio_construccion),
      'Año reforma':               val(cad?.anio_reforma),
      'Numero aseos/baños':        val(cad?.numero_banios || cad?.numero_aseos || cad?.aseos, '', true),
      'Posición exacta':           val(cad?.posicion_exacta),
      'Escaparates/ventanales':    val(cad?.escaparates),
      'Disposición':               val(cad?.disposicion_diafano),
      'Diafano?':                  val(cad?.disposicion_diafano),
      'Eventos':                   val(cad?.eventos),
      'Almacen/trastienda (m2)':   val(cad?.almacen_trastienda, '', true),
      'Terraza propia (Superficie m2)': val(cad?.terraza_patio, '', true),
      'Equipamiento':              val(cad?.equipamiento),
      'Certificación energética':   forceCertificacion(cad?.certificado_energetico || cad?.certificacion),
      'Aforo máximo':              val(cad?.aforo_maximo, '', true),
      'Limpieza':                  val(cad?.limpieza),
      'Tipo Via':                  val(cad?.tipo_via),
      'Nombre via':                val(cad?.nombre_via),
      'Numero Via':                val(cad?.numero_via || cad?.altura),
      'Pueblo/Barrio/distrito':    val(cad?.pueblo_barrio || cad?.pueblo),
      'Municipio':                 val(cad?.municipio),
      'Provincia':                 val(cad?.provincia),
      'Precio VENTA':              val(cad?.precio_venta, '', true),
      'Precio TRASPASO':           val(cad?.precio_traspaso, '', true),
      'Precio ALQUILER/mes':       val(cad?.precio_alquiler, '', true),
      'Fianza':                    val(cad?.fianza_meses || cad?.fianza, '', true),
      'Gastos de comunidad':       val(cad?.gastos_comunidad, '', true),
      'Negociable':                val(cad?.es_negociable),
      'Nombre contacto1':          val(cad?.nombre_contacto_1 || cad?.nombre_propietario || cad?.nombre_contacto),
      'Email propietario-gestor':  val(cad?.email),
      'Telefono1':                 val(data.from_number || data.to_number),
      'Vado (SI/NO)':              forceYesNo(cad?.vado),
      'Altura techos':             val(cad?.altura_techos),
      'Notas de Error':            !data.call_analysis?.call_successful ? val(data.call_analysis?.call_summary) : '',
      'Publicacion Autorizada?':   forceYesNo(cad?.publicacion_autorizada),
    };
    this.assignOperationColumns(
      mapping,
      sheet.headerValues || [],
      cad?.contrato || cad?.operacion,
      cad?.modalidad_traspaso,
    );
    this.assignDisponibilidadColumn(
      mapping,
      sheet.headerValues || [],
      cad?.disponibilidad,
    );

    // Solo incluir columnas que existen realmente en la hoja
    const rowValue: Record<string, string> = {};
    for (const [column, value] of Object.entries(mapping)) {
      if (knownHeaders.has(column)) {
        rowValue[column] = value;
      }
    }

    this.logger.debug(`Escribiendo en Localizados para call_id ${data.call_id}`);
    await sheet.addRow(rowValue as any);
    this.logger.log(`Fila agregada correctamente en Localizados para call_id: ${data.call_id}`);
  }

  /**
   * Escribe celdas concretas vía A1. Nunca row.save() (fila completa).
   * Lee la celda viva y no pisa un valor existente con vacío, cero o relleno.
   */
  async updateSpecificCells(
    sheet: GoogleSpreadsheetWorksheet,
    rowNumber: number,
    fields: Record<string, string | number | undefined | null>,
    existingRow?: { get: (key: string) => unknown },
  ): Promise<void> {
    await sheet.loadHeaderRow();
    const headers = sheet.headerValues || [];
    const headerSet = new Set(headers);

    const cells: { a1: string; header: string; value: string }[] = [];
    for (const [key, raw] of Object.entries(fields)) {
      if (raw === undefined || raw === null) continue;
      const value = String(raw).trim();
      if (!value) continue;

      const wanted = key.trim().toLowerCase();
      const matches = headers.filter(
        (h) => String(h || '').trim().toLowerCase() === wanted,
      );
      if (matches.length !== 1) {
        if (matches.length > 1) {
          this.logger.warn(
            `[updateSpecificCells] Fila ${rowNumber}: cabecera "${key}" duplicada — no se escribe para no mezclar columnas.`,
          );
        } else {
          this.logger.warn(
            `[updateSpecificCells] Fila ${rowNumber}: cabecera "${key}" no está en Localizados — valor no guardado.`,
          );
        }
        continue;
      }
      const header = matches[0];
      if (!headerSet.has(header)) continue;

      const forceClear = value === SHEET_FORCE_CLEAR;
      if (
        !forceClear &&
        isUrlImagenHeader(header) &&
        !isAcceptedImageCellValue(value)
      ) {
        this.logger.warn(
          `[updateSpecificCells] Fila ${rowNumber}: "${header}" no se pisa con un valor que no es URL/path de Drive ("${value.slice(0, 80)}").`,
        );
        continue;
      }

      const a1 = a1ForHeader(header, headers, rowNumber);
      if (!a1) continue;
      cells.push({ a1, header, value });
    }

    if (cells.length === 0) {
      this.logger.log(
        `[updateSpecificCells] Fila ${rowNumber}: sin celdas que cambiar.`,
      );
      return;
    }

    await sheet.loadCells(cells.map((c) => c.a1));
    const written: { a1: string; header: string; value: string }[] = [];
    const dirty = cells.flatMap(({ a1, header, value }) => {
      const cell = sheet.getCellByA1(a1);
      if (value === SHEET_FORCE_CLEAR) {
        if (String(cell.value ?? '').trim() === '') return [];
        cell.value = '';
        written.push({ a1, header, value: '' });
        return [cell];
      }
      const liveText = String(cell.value ?? '').trim();
      const previous =
        liveText !== '' ? cell.value : (existingRow?.get(header) ?? cell.value);
      if (!shouldWriteCell(previous, value)) {
        this.logger.log(
          `[updateSpecificCells] Fila ${rowNumber}: se conserva "${header}" (entrante vacío, cero, relleno o igual al valor actual).`,
        );
        return [];
      }
      cell.value = value;
      written.push({ a1, header, value });
      return [cell];
    });

    if (dirty.length === 0) {
      this.logger.log(
        `[updateSpecificCells] Fila ${rowNumber}: sin celdas que cambiar.`,
      );
      return;
    }
    // Solo estas celdas. saveUpdatedCells() volcaría otras celdas sucias de la caché
    // y puede escribir la descripción de una fila encima de otra.
    await sheet.saveCells(dirty);
    this.invalidateReadCache(sheet.title);

    this.logger.log(
      `[updateSpecificCells] Fila ${rowNumber} → ${written.map((c) => `${c.header}(${c.a1})="${c.value}"`).join(', ')}`,
    );
  }

  /**
   * Descripción comercial. En Localizados se reubica la fila por ID o URL.
   * En Trasmutados Otros se escribe la columna DL de la ficha con ese mismo
   * ID o URL: el número de fila de Localizados no se reutiliza.
   */
  async writePropertyDescription(args: {
    sourceSheet: GoogleSpreadsheetWorksheet;
    sourceRow: IsolatedSheetRow;
    content: string;
    sourceRows?: IsolatedSheetRow[];
    trasmutados?: {
      sheet: GoogleSpreadsheetWorksheet;
      rows: IsolatedSheetRow[];
    } | null;
  }): Promise<void> {
    const content = String(args.content || '').trim();
    if (!content) return;

    const sourceHeaders = args.sourceSheet.headerValues || [];
    const identity = readSheetRowIdentity(args.sourceRow, sourceHeaders);
    const sourceRows =
      args.sourceRows ?? (await this.getAllRows(args.sourceSheet)).rows;
    const sourceTarget = resolveRowForCellUpdate(
      sourceRows,
      args.sourceRow.rowNumber,
      identity,
      sourceHeaders,
    );

    if (!sourceTarget) {
      this.logger.warn(
        `[Descripción] No se escribe en "${args.sourceSheet.title}": ninguna fila coincide con el ID o la URL (pista fila ${args.sourceRow.rowNumber}).`,
      );
    } else {
      if (sourceTarget.rowNumber !== args.sourceRow.rowNumber) {
        this.logger.warn(
          `[Descripción] La ficha pasó de la fila ${args.sourceRow.rowNumber} a la ${sourceTarget.rowNumber}. Se usa el ID o la URL, no el número antiguo.`,
        );
      }
      const fields: Record<string, string> = {};
      for (const header of descriptionHeadersIn(sourceHeaders)) {
        fields[header] = content;
      }
      if (Object.keys(fields).length === 0) {
        await this.writeCellByLetter(
          args.sourceSheet,
          sourceTarget.rowNumber,
          SHEET_COL_DESCRIPCION,
          content,
        );
      } else {
        await this.updateSpecificCells(
          args.sourceSheet,
          sourceTarget.rowNumber,
          fields,
          sourceTarget,
        );
      }
    }

    const trasmutados =
      args.trasmutados !== undefined
        ? args.trasmutados
        : await this.readSheetIfPresent(TRASMUTADOS_SHEET_TITLES);
    if (!trasmutados) {
      this.logger.warn(
        '[Descripción] Pestaña Trasmutados Otros no encontrada — no se escribe la columna DL.',
      );
      return;
    }
    if (!identityHasKey(identity)) {
      this.logger.warn(
        `[Descripción] Trasmutados Otros: la fila ${args.sourceRow.rowNumber} no tiene ID único ni URL de la propiedad. No se usa el número de fila.`,
      );
      return;
    }

    const trasHeaders = trasmutados.sheet.headerValues || [];
    const target = findRowByIdentity(trasmutados.rows, identity, trasHeaders);
    if (!target) {
      this.logger.warn(
        '[Descripción] Trasmutados Otros: ninguna fila con el mismo ID o URL. No se pisa otra ficha.',
      );
      return;
    }

    const named = descriptionHeadersIn(trasHeaders);
    const dlHeader = columnLetterHeader(trasHeaders, SHEET_COL_DESCRIPCION);
    const fields: Record<string, string> = {};
    for (const header of named) fields[header] = content;
    if (Object.keys(fields).length > 0) {
      await this.updateSpecificCells(
        trasmutados.sheet,
        target.rowNumber,
        fields,
        target,
      );
    }
    const dlAlreadyNamed = !!dlHeader && named.includes(dlHeader);
    if (!dlAlreadyNamed) {
      await this.writeCellByLetter(
        trasmutados.sheet,
        target.rowNumber,
        SHEET_COL_DESCRIPCION,
        content,
      );
    }
    this.logger.log(
      `[Descripción] Trasmutados Otros fila ${target.rowNumber} columna ${SHEET_COL_DESCRIPCION} localizada por ID/URL (no la fila ${args.sourceRow.rowNumber} de ${args.sourceSheet.title}).`,
    );
  }

  async readSheetIfPresent(
    titles: readonly string[],
  ): Promise<{
    sheet: GoogleSpreadsheetWorksheet;
    rows: IsolatedSheetRow[];
  } | null> {
    await this.doc.loadInfo();
    const sheet = this.findWorksheet(titles);
    if (!sheet) return null;
    return this.getAllRows(sheet);
  }

  private findWorksheet(
    titles: readonly string[],
  ): GoogleSpreadsheetWorksheet | null {
    for (const title of titles) {
      const exact = this.doc.sheetsByTitle[title];
      if (exact) return exact;
    }
    const wanted = new Set(
      titles.map((title) => normalizeSheetHeader(title).replace(/\s+/g, '')),
    );
    return (
      this.doc.sheetsByIndex.find((sheet) =>
        wanted.has(normalizeSheetHeader(sheet.title).replace(/\s+/g, '')),
      ) ?? null
    );
  }

  private async writeCellByLetter(
    sheet: GoogleSpreadsheetWorksheet,
    rowNumber: number,
    letter: string,
    value: string,
  ): Promise<void> {
    const a1 = `${letter}${rowNumber}`;
    await sheet.loadCells(a1);
    const cell = sheet.getCellByA1(a1);
    if (!shouldWriteCell(cell.value, value)) return;
    cell.value = value;
    await sheet.saveCells([cell]);
    this.invalidateReadCache(sheet.title);
    this.logger.log(
      `[updateSpecificCells] Fila ${rowNumber} → ${letter}(${a1}) escrita`,
    );
  }

  /** Tracking del bot (outbound). Solo cabeceras de tracking. */
  async updateTrackingCells(
    sheet: GoogleSpreadsheetWorksheet,
    rowNumber: number,
    fields: Record<string, string | number | undefined | null>,
    existingRow?: { get: (key: string) => unknown },
  ): Promise<void> {
    await sheet.loadHeaderRow();
    const allowed = filterTrackingFields(fields, sheet.headerValues || []);
    await this.updateSpecificCells(sheet, rowNumber, allowed, existingRow);
  }

  /**
   * Actualiza columnas de trazabilidad (FN: Estado lead, FO: Clasificacion WA,
   * FP: Proximo seguimiento, FS: Motivo disponibilidad, O: Ilocalizable)
   * localizando la fila por teléfono (con hint opcional de fila).
   */
  async updateTraceabilityByPhone(
    phone: string,
    fields: {
      estadoLead?: string;
      clasificacionWa?: string;
      proximoSeguimiento?: string;
      motivoDisponibilidad?: string;
      ilocalizable?: 'SI' | 'NO';
      disponibilidad?: 'SI' | 'NO';
    },
    hintRowNumber?: number | null,
  ): Promise<boolean> {
    const target = this.normalizePhoneDigits(phone);
    if (!target) return false;
    const { sheet, rows } = await this.getAllRows('Localizados');
    const phoneMatches = (r: IsolatedSheetRow): boolean => {
      const tels = [
        r.get('Telefono1'),
        r.get('Telefono2'),
        r.get('Telefono3'),
        r.get('Teléfono contacto1'),
        r.get('Teléfono contacto 1'),
      ].map((v) => this.normalizePhoneDigits(v));
      return tels.includes(target);
    };

    let row: IsolatedSheetRow | undefined;
    if (hintRowNumber != null) {
      const hinted = rows.find((r) => r.rowNumber === hintRowNumber);
      if (hinted && phoneMatches(hinted)) row = hinted;
    }
    if (!row) {
      row = rows.find(phoneMatches);
    }
    if (!row) return false;

    const tracking: Record<string, string | undefined> = {
      'Estado lead': fields.estadoLead,
      'Clasificacion WA': fields.clasificacionWa,
      'Proximo seguimiento': fields.proximoSeguimiento,
      'Motivo disponibilidad': fields.motivoDisponibilidad?.slice(0, 200),
      Ilocalizable: fields.ilocalizable,
    };
    await this.updateTrackingCells(sheet, row.rowNumber, tracking, row);
    if (fields.disponibilidad) {
      const dispHeader =
        findDisponibilidadHeader(sheet.headerValues || []) || 'Disponibilidad';
      await this.updateSpecificCells(
        sheet,
        row.rowNumber,
        { [dispHeader]: fields.disponibilidad },
        row,
      );
    }
    return true;
  }

  /**
   * Write-back tras publicar en WordPress (reviewed sync).
   * Escribe ID_WP / Referencia / Propietario contactado?=SI por nombre de cabecera.
   */
  async writeWordPressPublishWriteback(
    sheet: GoogleSpreadsheetWorksheet,
    rowNumber: number,
    postId: number | string,
    existingRow?: IsolatedSheetRow,
  ): Promise<void> {
    const fields = buildWpPublishWritebackFields(postId);
    await this.updateTrackingCells(sheet, rowNumber, fields, existingRow);
    await this.writeWpPostIdColumnD(sheet, rowNumber, postId);
    await this.writePropietarioContactadoColumnK(sheet, rowNumber);
    this.logger.log(
      `[writeWordPressPublishWriteback] Fila ${rowNumber} post_id=${postId} Propietario contactado?="${WP_PUBLISH_CONTACTED_VALUE}"`,
    );
  }

  /**
   * Tras llamada Retell: tracking + solo celdas de inmueble que Retell
   * extraiga con valor nuevo no vacío (precio, superficie, estado, …).
   */
  async updateRowByPhone(
    phoneCalled: string,
    data: RetellPayload,
    publicadoWP?: string,
    wpPostId?: number | string,
    hintRowNumber?: number | null,
    safeCad?: RetellCad,
  ): Promise<void> {
    const located = await this.findLocalizadosRowByPhone(
      phoneCalled,
      hintRowNumber,
    );

    if (!located) {
      this.logger.warn(`No se encontró ninguna fila para el teléfono: ${phoneCalled}`);
      return;
    }

    const { sheet, row } = located;

    const now = new Date();
    const pad = (n: number) => n.toString().padStart(2, '0');
    const formattedDateTime = `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const contactDate = now.toLocaleDateString('es-ES', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });

    const publicado =
      publicadoWP === undefined || publicadoWP === null
        ? undefined
        : ['SI', 'SÍ', 'TRUE', 'YES', '1'].includes(
              String(publicadoWP).trim().toUpperCase(),
            )
          ? 'Si'
          : 'No';

    const tracking: Record<string, string | number | undefined> = {
      Llamado: 'SI',
      'Call ID': data.call_id,
      'Fecha actualizacion': formattedDateTime,
      'Fecha Llamada': formattedDateTime,
      'Fecha llamada': formattedDateTime,
      'Propietario contactado?': isOwnerConversationComplete(
        data as Record<string, any>,
      )
        ? contactDate
        : undefined,
      'Publicado Popalicer?': publicado,
      'WP Post ID': wpPostId,
      'Wp Post ID': wpPostId,
      Referencia: wpPostId,
      'Referencia / WP Post ID': wpPostId,
      'Notas de Error':
        data.call_analysis?.call_successful === false
          ? data.call_analysis?.call_summary
          : undefined,
    };

    const cadForSheet =
      safeCad !== undefined ? safeCad : data.call_analysis?.custom_analysis_data;

    const propertyUpdates = buildCadPropertyUpdates(
      cadForSheet,
      (header) => row.get(header),
      sheet.headerValues || [],
    );

    this.logger.log(
      `[updateRowByPhone] Fila ${row.rowNumber} tel=${phoneCalled} tracking + ${Object.keys(propertyUpdates).length} celdas inmueble: ${Object.keys(propertyUpdates).join(', ') || '(sin cambios)'}`,
    );

    await this.updateSpecificCells(
      sheet,
      row.rowNumber,
      { ...tracking, ...propertyUpdates },
      row,
    );

    if (wpPostId) {
      await this.writeWpPostIdColumnD(sheet, row.rowNumber, wpPostId);
    }
  }

  /**
   * Escribe ID_WP / Referencia por nombre de cabecera (nunca columna D fija).
   */
  async writeWpPostIdColumnD(
    sheet: GoogleSpreadsheetWorksheet,
    rowNumber: number,
    wpPostId: number | string,
  ): Promise<void> {
    await sheet.loadHeaderRow();
    const headers = sheet.headerValues || [];
    const candidates = [
      'ID_WP',
      'WP Post ID',
      'Wp Post ID',
      'Referencia',
      'Referencia / WP Post ID',
    ];
    const header =
      candidates.find((h) => headers.includes(h)) ||
      headers.find((h) =>
        /id[_\s]?wp|wp\s*post\s*id|referencia/i.test(String(h || '')),
      );
    if (!header) {
      this.logger.warn(
        `[WP Post ID] No hay cabecera ID_WP/Referencia en Localizados — no se escribe ${wpPostId}`,
      );
      return;
    }
    const a1 = a1ForHeader(header, headers, rowNumber);
    if (!a1) return;
    await sheet.loadCells(a1);
    const cell = sheet.getCellByA1(a1);
    const next = String(wpPostId).trim();
    if (!next || String(cell.value ?? '').trim() === next) {
      return;
    }
    cell.value = next;
    await sheet.saveCells([cell]);
    this.invalidateReadCache(sheet.title);
    this.logger.log(`[WP Post ID] header="${header}" ${a1} ← ${next}`);
  }

  /**
   * Escribe "Propietario contactado?" por nombre de cabecera (nunca columna K fija).
   */
  async writePropietarioContactadoColumnK(
    sheet: GoogleSpreadsheetWorksheet,
    rowNumber: number,
  ): Promise<void> {
    await sheet.loadHeaderRow();
    const headers = sheet.headerValues || [];
    const header =
      headers.find((h) => h === 'Propietario contactado?') ||
      headers.find((h) =>
        /propietario\s*contactad/i.test(String(h || '')),
      );
    if (!header) {
      this.logger.warn(
        '[Propietario contactado?] Cabecera no encontrada — no se escribe SI',
      );
      return;
    }
    const a1 = a1ForHeader(header, headers, rowNumber);
    if (!a1) return;
    await sheet.loadCells(a1);
    const cell = sheet.getCellByA1(a1);
    const next = WP_PUBLISH_CONTACTED_VALUE;
    if (String(cell.value ?? '').trim() === next) {
      return;
    }
    cell.value = next;
    await sheet.saveCells([cell]);
    this.invalidateReadCache(sheet.title);
    this.logger.log(`[Propietario contactado?] header="${header}" ${a1} ← ${next}`);
  }

  async testUpdateAsNewRow(data: RetellPayload, publicadoWP: string = 'NO'): Promise<void> {
    const sheet: GoogleSpreadsheetWorksheet = this.doc.sheetsByTitle['Localizados'] || this.doc.sheetsByIndex[0];
    await sheet.loadHeaderRow();

    const knownHeaders = new Set(sheet.headerValues);
    const cad = data.call_analysis?.custom_analysis_data;

    // Función auxiliar para sanitizar valores
    const sanitize = (v: any, cleanSymbols: boolean = false) => {
      if (v === undefined || v === null) return '';
      let s = String(v).trim();
      const lowerS = s.toLowerCase();
      if (lowerS === 'no especificado' || lowerS === 'unknown' || lowerS === 'undefined' || lowerS === 'null') {
        return '';
      }
      if (cleanSymbols) {
        // Limpiar símbolos de moneda y unidades para campos numéricos
        s = s.replace(/[€$m²\s]/g, '').replace(',', '.');
      }
      return s;
    };

    const val = (v: any, fallback: string = '', cleanSymbols: boolean = false) => {
      const s = sanitize(v, cleanSymbols);
      return s !== '' ? s : fallback;
    };

    // Funciones de validación de negocio
    const forceYesNo = (v: any) => {
      const s = String(v || '').toUpperCase().trim();
      return ['SI', 'SÍ', 'TRUE', '1', 'YES'].includes(s) ? 'SI' : 'NO';
    };

    const forceEstado = (v: any) => {
      const options = ['En construcción', 'Nuevo', 'Reformado', 'Buen estado', 'Buena conservación', 'Segunda mano - por Reformar'];
      const s = String(v || '').trim();
      const found = options.find(opt => opt.toLowerCase() === s.toLowerCase());
      return found || 'Buen estado'; // Valor por defecto
    };

    const forceCertificacion = (v: any) => {
      const options = ['No consta', 'Exento', 'En tramite', 'A', 'B', 'C', 'D', 'F', 'G'];
      const s = String(v || '').trim().toUpperCase();
      const found = options.find(opt => opt.toUpperCase() === s);
      if (found) return found;
      if (s === 'A' || s === 'B' || s === 'C' || s === 'D' || s === 'F' || s === 'G') return s;
      return 'No consta'; // Valor por defecto
    };

    const forcePublicadoPopalicer = (v: any) => {
      const options = ['Si', 'No', 'No en este momento', 'Posiblemente en un futuro', 'No estoy seguro ahora'];
      const s = String(v || '').trim();
      const found = options.find(opt => opt.toLowerCase() === s.toLowerCase());
      return found || 'No'; // Valor por defecto
    };

    const mapping: Record<string, string> = {
      'Llamado por':               'Localisto (TEST)',
      'Tipo de inmueble':          val(cad?.tipo_inmueble),
      'Información adicional':     val(data.call_analysis?.call_summary || cad?.informacion_adicional),
      'Superficie Total':          val(cad?.superficie_total, '', true),
      'Superficie util':           val(cad?.superficie_util, '', true),
      'Negocio anterior':          val(cad?.negocio_anterior),
      'Estado':                    forceEstado(cad?.estado),
      'Año de construcción':       val(cad?.anio_construccion),
      'Año reforma':               val(cad?.anio_reforma),
      'Numero aseos/baños':        val(cad?.numero_banios || cad?.numero_aseos, '', true),
      'Posición exacta':           val(cad?.posicion_exacta),
      'Escaparates/ventanales':    val(cad?.escaparates),
      'Diafano?':                  val(cad?.disposicion_diafano),
      'Eventos':                   val(cad?.eventos),
      'Almacen/trastienda (m2)':   val(cad?.almacen_trastienda, '', true),
      'Terraza propia (Superficie m2)': val(cad?.terraza_patio, '', true),
      'Equipamiento':              val(cad?.equipamiento),
      'Certificación energética':   forceCertificacion(cad?.certificado_energetico || cad?.certificacion),
      'Aforo máximo':              val(cad?.aforo_maximo, '', true),
      'Limpieza':                  val(cad?.limpieza),
      'Tipo Via':                  val(cad?.tipo_via),
      'Nombre via':                val(cad?.nombre_via),
      'Numero Via':                val(cad?.numero_via),
      'Pueblo/Barrio/distrito':    val(cad?.pueblo_barrio || cad?.pueblo),
      'Municipio':                 val(cad?.municipio),
      'Provincia':                 val(cad?.provincia),
      'Precio VENTA':              val(cad?.precio_venta, '', true),
      'Precio TRASPASO':           val(cad?.precio_traspaso, '', true),
      'Precio ALQUILER/mes':       val(cad?.precio_alquiler, '', true),
      'Fianza':                    val(cad?.fianza_meses || cad?.fianza, '', true),
      'Gastos de comunidad':       val(cad?.gastos_comunidad, '', true),
      'Negociable':                val(cad?.es_negociable),
      'Vado (SI/NO)':              forceYesNo(cad?.vado),
      'Altura techos':             val(cad?.altura_techos),
      'Propietario contactado?':    data.call_analysis?.call_successful ? new Date().toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric' }) : 'NO',
      'Publicado Popalicer?':      forcePublicadoPopalicer(publicadoWP),
      'Publicacion Autorizada?':   forceYesNo(cad?.publicacion_autorizada),
      'Ilocalizable':              val(cad?.Ilocalizable),
      'Email propietario-gestor':  val(cad?.email_propietario_gestor || cad?.email),
      'Email Avisos':              val(cad?.email_avisos),
      'Fecha actualizacion':       new Date().toLocaleString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).replace(',', ''),
      'Telefono1':                 val(data.from_number || data.to_number),
      'Llamado':                   'SI',
    };

    // Lógica de asignación para los bloques de contactos según cad?.target_contact
    if (cad?.target_contact === 'contacto_1') {
      mapping['Nombre contacto1'] = val(cad?.nombre_contacto_1);
      mapping['Contacto1 con'] = val(cad?.contacto_1_con);
      mapping['Contacto1 por'] = val(cad?.contacto_1_por);
    } else if (cad?.target_contact === 'contacto_2') {
      mapping['Nombre contacto2'] = val(cad?.nombre_contacto_2);
      mapping['Contacto2 con'] = val(cad?.contacto_2_con);
      mapping['Contacto2 por'] = val(cad?.contacto_2_por);
    } else if (cad?.target_contact === 'contacto_3') {
      mapping['Nombre contacto3'] = val(cad?.nombre_contacto_3);
      mapping['Contacto3 con'] = val(cad?.contacto_3_con);
      mapping['Contacto3 por'] = val(cad?.contacto_3_por);
    }

    this.assignOperationColumns(
      mapping,
      sheet.headerValues || [],
      cad?.contrato || cad?.operacion,
      cad?.modalidad_traspaso,
    );
    this.assignDisponibilidadColumn(
      mapping,
      sheet.headerValues || [],
      cad?.disponibilidad,
    );

    const rowValue: Record<string, string> = {};
    for (const [column, value] of Object.entries(mapping)) {
      if (knownHeaders.has(column)) {
        rowValue[column] = value;
      }
    }

    await sheet.addRow(rowValue as any);
    this.logger.log(`Fila de TEST agregada correctamente en Localizados para call_id: ${data.call_id}`);
  }

  /** Escribe Operación y modalidad de traspaso en la cabecera real de la hoja. */
  private assignOperationColumns(
    mapping: Record<string, string>,
    headerValues: readonly string[],
    contrato: unknown,
    modalidad?: unknown,
  ): void {
    const operacionHeader = findOperacionHeader(headerValues);
    const operacion = formatOperationCell(contrato);
    if (operacionHeader && operacion) mapping[operacionHeader] = operacion;

    const modalidadHeader = findTraspasoModalidadHeader(headerValues);
    const modalidadValue = resolveTraspasoModalidad(operacion || contrato, modalidad);
    if (modalidadHeader && modalidadValue) {
      mapping[modalidadHeader] = modalidadValue;
    }
  }

  /** Columna H: SI/NO de la llamada. No pisa Operación ni modalidad de traspaso. */
  private assignDisponibilidadColumn(
    mapping: Record<string, string>,
    headerValues: readonly string[],
    disponibilidad: unknown,
  ): void {
    const header = findDisponibilidadHeader(headerValues);
    const value = parseDisponibilidadConfirmada(disponibilidad);
    if (!header || !value) return;
    const operacionHeader = findOperacionHeader(headerValues);
    const modalidadHeader = findTraspasoModalidadHeader(headerValues);
    if (header === operacionHeader || header === modalidadHeader) return;
    mapping[header] = value;
  }

  /**
   * Lee el texto de una celda A1 en una pestaña concreta (p. ej. Config_X!B2).
   * Devuelve null si la pestaña no existe o la celda está vacía.
   */
  async getCellText(
    sheetTitle: string,
    a1: string,
  ): Promise<string | null> {
    await this.doc.loadInfo();
    const sheet = this.doc.sheetsByTitle[sheetTitle];
    if (!sheet) {
      this.logger.warn(
        `[getCellText] Pestaña "${sheetTitle}" no encontrada`,
      );
      return null;
    }

    await sheet.loadCells(a1);
    const cell = sheet.getCellByA1(a1);
    const raw = cell.formattedValue ?? cell.value;
    if (raw === undefined || raw === null) return null;
    const text = String(raw).trim().replace(/\\n/g, '\n');
    return text || null;
  }
}

interface RetellPayload {
  call_id: string;
  agent_id: string;
  from_number?: string;
  to_number?: string;
  call_analysis?: {
    call_successful?: boolean;
    call_summary?: string;
    custom_analysis_data?: {
      target_contact?: string;
      publicacion_autorizada?: string;
      contrato?: string;
      operacion?: string;
      modalidad_traspaso?: string;
      Ilocalizable?: string;
      email_avisos?: string;
      nombre_contacto_1?: string;
      nombre_contacto_2?: string;
      nombre_contacto_3?: string;
      contacto_1_con?: string;
      contacto_2_con?: string;
      contacto_3_con?: string;
      contacto_1_por?: string;
      contacto_2_por?: string;
      contacto_3_por?: string;
      telefono_contacto_1?: string;
      telefono_contacto_2?: string;
      telefono_contacto_3?: string;
      email_propietario_gestor?: string;
      tipo_inmueble?: string;
      disponibilidad?: string;
      estado?: string;
      anio_construccion?: string;
      anio_reforma?: string;
      num_plantas?: string;
      superficie_total?: string;
      superficie_util?: string;
      aseos?: string;
      vado?: string;
      altura_techos?: string;
      iluminacion?: string;
      suelos?: string;
      certificacion?: string;
      provincia?: string;
      municipio?: string;
      pueblo?: string;
      tipo_via?: string;
      nombre_via?: string;
      altura?: string;
      precio_venta?: string;
      precio_traspaso?: string;
      precio_alquiler?: string;
      fianza?: string;
      gastos_comunidad?: string;
      es_negociable?: string;
      negocio_anterior?: string;
      nombre_propietario?: string;
      nombre_contacto?: string;
      contacto_preferido?: string;
      email?: string;
      informacion_adicional?: string;
      numero_aseos?: string;
      numero_via?: string;
      pueblo_barrio?: string;
      fianza_meses?: string;
      posicion_exacta?: string;
      numero_banios?: string;
      escaparates?: string;
      'disposicion_diafano?'?: string;
      disposicion_diafano?: string;
      eventos?: string;
      almacen_trastienda?: string;
      terraza_patio?: string;
      equipamiento?: string;
      certificado_energetico?: string;
      aforo_maximo?: string;
      limpieza?: string;
      url_imagen?: string;
      imagen_url?: string;
      imagen_drive?: string;
      google_drive_url?: string;
      drive_url?: string;
      foto_url?: string;
      url_foto?: string;
      image_url?: string;
    };
  };
}

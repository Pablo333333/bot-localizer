import {
  classifyRetellCall,
  extractSafeCallPropertyCad,
  extractSheetRowHintFromCall,
} from './call-owner-classification';

describe('call-owner-classification', () => {
  it('clasifica la llamada real de fila 442 (ya está alquilado) como NO_DISPONIBLE y bloquea alucinaciones', () => {
    const call442 = {
      call_id: 'call_5d529e8e37148098ad6b8c15098',
      duration_ms: 34400,
      call_status: 'ended',
      disconnection_reason: 'agent_hangup',
      transcript:
        'Agent: ¿el inmueble sigue actualmente disponible?\nUser: No, ya está alquilado.\nAgent: Perfecto, muchas gracias por avisar.',
      call_analysis: {
        call_successful: true,
        in_voicemail: false,
        call_summary:
          'El agente llamó para confirmar la disponibilidad de un local en Carretera de Cádiz. El usuario confirmó que el inmueble ya está alquilado.',
        custom_analysis_data: {
          disponibilidad: 'NO',
          'publicacion_autorizada?': 'SI',
          certificacion: 'En tramite',
          tipo_via: 'Carretera',
          nombre_via: 'Cádiz',
          descripcion_generada: 'Local actualmente no disponible...',
        },
      },
      retell_llm_dynamic_variables: {
        precio_alquiler: 'setecientos euros',
        disponibilidad: 'ALQUILER',
        sheet_row_number: '442',
      },
    };

    const res = classifyRetellCall(call442);
    expect(res.classification).toBe('NO_DISPONIBLE');
    expect(res.motive).toBe('Ya está alquilado');
    expect(res.hadConversation).toBe(true);

    const safeCad = extractSafeCallPropertyCad(call442, res);
    expect(safeCad).toEqual({ disponibilidad: 'NO' });
    expect(extractSheetRowHintFromCall(call442)).toBe(442);
  });

  it('clasifica llamada corta sin respuesta (<8s) como SIN_CONTACTO y no vuelca CAD alucinado', () => {
    const shortCall = {
      call_id: 'call_6dc8457dec77b860c7091993935',
      duration_ms: 7175,
      call_status: 'ended',
      disconnection_reason: 'user_hangup',
      call_analysis: {
        call_successful: false,
        call_summary:
          'El agente realizó una llamada para confirmar la disponibilidad de una nave en Mollina, pero no obtuvo respuesta para continuar la conversación.',
        custom_analysis_data: {
          disponibilidad: 'SI',
          certificacion: 'En tramite',
          municipio: 'Mollina',
        },
      },
    };

    const res = classifyRetellCall(shortCall);
    expect(res.classification).toBe('SIN_CONTACTO');
    expect(res.hadConversation).toBe(false);
    expect(extractSafeCallPropertyCad(shortCall, res)).toEqual({});
  });

  it('clasifica buzón de voz / dial_no_answer como SIN_CONTACTO', () => {
    const vm = {
      duration_ms: 2876,
      call_status: 'ended',
      disconnection_reason: 'voicemail_reached',
      call_analysis: {
        call_successful: false,
        in_voicemail: true,
        call_summary: 'La llamada fue redirigida al buzón de voz.',
        custom_analysis_data: { disponibilidad: 'SI' },
      },
    };
    const res = classifyRetellCall(vm);
    expect(res.classification).toBe('SIN_CONTACTO');
    expect(extractSafeCallPropertyCad(vm, res)).toEqual({});
  });

  it('clasifica NO_INTERESADO sin marcar el inmueble como no disponible', () => {
    const rejected = {
      duration_ms: 25000,
      call_status: 'ended',
      disconnection_reason: 'user_hangup',
      transcript:
        'Agent: ¿Le interesaría anunciarlo gratis?\nUser: No me interesa trabajar con portales ni agencias, gracias.',
      call_analysis: {
        call_successful: false,
        call_summary:
          'El propietario indicó que no le interesa publicar el anuncio.',
        custom_analysis_data: {
          disponibilidad: 'NO',
          'publicacion_autorizada?': 'NO',
        },
      },
    };
    const res = classifyRetellCall(rejected);
    expect(res.classification).toBe('NO_INTERESADO');

    const safeCad = extractSafeCallPropertyCad(rejected, res);
    expect(safeCad.disponibilidad).toBeUndefined();
    expect(safeCad['publicacion_autorizada?']).toBeUndefined();
  });

  it('clasifica NO_CONTACTAR cuando pide que no le vuelvan a llamar y no toca datos del inmueble', () => {
    const optOut = {
      duration_ms: 14000,
      call_status: 'ended',
      disconnection_reason: 'user_hangup',
      transcript:
        'User: Por favor no me vuelvas a llamar ni me escribas más, saca mi número de la lista.',
      call_analysis: {
        call_successful: false,
        call_summary: 'El interlocutor pidió no volver a ser contactado.',
        custom_analysis_data: { disponibilidad: 'NO' },
      },
    };
    const res = classifyRetellCall(optOut);
    expect(res.classification).toBe('NO_CONTACTAR');
    expect(extractSafeCallPropertyCad(optOut, res)).toEqual({});
  });

  it('clasifica DISPONIBLE, filtra "En tramite" si no se mencionó y no arrastra llm_dynamic_variables habladas', () => {
    const available = {
      duration_ms: 65000,
      call_status: 'ended',
      disconnection_reason: 'agent_hangup',
      transcript:
        'Agent: ¿Sigue disponible?\nUser: Sí, sigue disponible. Son 950 euros al mes y tiene 120 metros cuadrados.',
      call_analysis: {
        call_successful: true,
        call_summary:
          'El propietario confirmó que el local sigue disponible por 950 euros al mes y 120 m2.',
        custom_analysis_data: {
          disponibilidad: 'SI',
          precio_alquiler: 950,
          superficie_total: 120,
          certificacion: 'En tramite',
          Ilocalizable: '0',
        },
      },
      retell_llm_dynamic_variables: {
        precio_alquiler: 'setecientos euros',
        disponibilidad: 'ALQUILER',
      },
    };

    const res = classifyRetellCall(available);
    expect(res.classification).toBe('DISPONIBLE');

    const safeCad = extractSafeCallPropertyCad(available, res);
    expect(safeCad.disponibilidad).toBe('SI');
    expect(safeCad.precio_alquiler).toBe(950);
    expect(safeCad.superficie_total).toBe(120);
    expect(safeCad.certificacion).toBeUndefined();
    expect(safeCad.Ilocalizable).toBeUndefined();
  });

  it('clasifica respuesta ambigua como AMBIGUO y no modifica datos críticos automáticamente', () => {
    const ambiguous = {
      duration_ms: 19000,
      call_status: 'ended',
      disconnection_reason: 'user_hangup',
      transcript:
        'User: Pues no estoy seguro, tendrías que hablarlo con mi hermano porque lleva varios locales.',
      call_analysis: {
        call_successful: false,
        call_summary:
          'El interlocutor no pudo confirmar el estado del inmueble y mencionó a su hermano.',
        custom_analysis_data: {
          disponibilidad: '',
          municipio: 'Málaga',
        },
      },
    };
    const res = classifyRetellCall(ambiguous);
    expect(res.classification).toBe('AMBIGUO');
    expect(extractSafeCallPropertyCad(ambiguous, res)).toEqual({});
  });

  it('clasifica posponer ("ahora mismo no puedo atenderte") como SIN_CONTACTO aunque Retell alucine disponibilidad=SI', () => {
    const postponeCall = {
      call_id: 'call_78cb06f41dda8f1492b89f7a492',
      duration_ms: 21000,
      call_status: 'ended',
      disconnection_reason: 'user_hangup',
      transcript:
        'Agent: ¿Le pillo en un momento?\nUser: Ahora mismo no puedo atenderte, llámame luego por favor.',
      call_analysis: {
        call_successful: true,
        call_summary: 'El propietario indicó que ahora mismo no puede atender la llamada.',
        custom_analysis_data: {
          disponibilidad: 'SI',
          'publicacion_autorizada?': 'SI',
        },
      },
    };
    const res = classifyRetellCall(postponeCall);
    expect(res.classification).toBe('SIN_CONTACTO');
    expect(res.isPostpone).toBe(true);
    expect(extractSafeCallPropertyCad(postponeCall, res)).toEqual({});
  });

  it('cuelgue temprano <20s diciendo solo "Sí." no se clasifica como DISPONIBLE', () => {
    const quickHangup = {
      call_id: 'call_ef3b12b40204d36e8fd1baf28ec',
      duration_ms: 14500,
      call_status: 'ended',
      disconnection_reason: 'user_hangup',
      transcript:
        'Agent: ¿Hablo con el propietario del local en Calle Nueva?\nUser: Sí.\nAgent: ¿Sigue disponible?',
      call_analysis: {
        call_successful: true,
        call_summary: 'Llamada cortada tras confirmación inicial.',
        custom_analysis_data: {
          disponibilidad: 'SI',
          'publicacion_autorizada?': 'SI',
        },
      },
    };
    const res = classifyRetellCall(quickHangup);
    expect(res.classification).toBe('SIN_CONTACTO');
    expect(extractSafeCallPropertyCad(quickHangup, res)).toEqual({});
  });

  it('fila 414 ("alquilado pero lo estoy vendiendo") NO se clasifica como NO_DISPONIBLE', () => {
    const row414 = {
      call_id: 'call_3b8a83c2ea62a74a4520cee349e',
      duration_ms: 48000,
      call_status: 'ended',
      disconnection_reason: 'agent_hangup',
      transcript:
        'Agent: ¿El inmueble sigue disponible?\nUser: El local está alquilado ahora mismo, pero lo estoy vendiendo, sigue en venta.',
      call_analysis: {
        call_successful: true,
        call_summary:
          'El local está alquilado pero el propietario confirma que sigue en venta.',
        custom_analysis_data: {
          disponibilidad: 'NO',
          contrato: 'Venta',
        },
      },
    };
    const res = classifyRetellCall(row414);
    expect(res.classification).toBe('DISPONIBLE');
    const safeCad = extractSafeCallPropertyCad(row414, res);
    expect(safeCad.disponibilidad).toBe('SI');
  });
});

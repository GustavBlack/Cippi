/* Shared language list: used by the content script and the popup. */
var LANGUAGE_LIST = [
  'Afrikaans', 'Albanian', 'Amharic', 'Arabic', 'Armenian', 'Azerbaijani',
  'Basque', 'Belarusian', 'Bengali', 'Bulgarian', 'Burmese', 'Catalan', 'Cantonese Chinese',
  'Croatian', 'Czech', 'Danish', 'Dutch', 'English', 'Estonian', 'Filipino',
  'Finnish', 'French', 'Galician', 'Georgian', 'German', 'Greek', 'Gujarati',
  'Hausa', 'Hebrew', 'Hindi', 'Hungarian', 'Icelandic', 'Indonesian', 'Irish',
  'Italian', 'Japanese', 'Kannada', 'Kazakh', 'Khmer', 'Kyrgyz', 'Lao',
  'Latvian', 'Lithuanian', 'Luxembourgish', 'Macedonian', 'Malay', 'Malayalam',
  'Maltese', 'Mandarin Chinese', 'Marathi', 'Norwegian', 'Persian', 'Polish',
  'Portuguese', 'Punjabi', 'Romanian', 'Russian', 'Serbian', 'Sinhala', 'Slovak',
  'Slovenian', 'Spanish', 'Swahili', 'Swedish', 'Tajik', 'Tamil', 'Telugu',
  'Thai', 'Turkish', 'Turkmen', 'Ukrainian', 'Urdu', 'Uzbek', 'Vietnamese',
  'Welsh', 'Yoruba'
].filter((v, i, a) => a.indexOf(v) === i).sort((a, b) => a.localeCompare(b));

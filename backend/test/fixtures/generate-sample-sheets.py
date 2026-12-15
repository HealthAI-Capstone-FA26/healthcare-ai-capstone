import random, sys
from PIL import Image, ImageDraw, ImageFont, ImageFilter
import numpy as np
F="/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"; FB="/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
def sheet(rows, layout, out, degrade):
    img=Image.new("RGB",(1240,1900),"white"); d=ImageDraw.Draw(img)
    f=ImageFont.truetype(F,24); fb=ImageFont.truetype(FB,30); fh=ImageFont.truetype(FB,22)
    d.text((330,40),"KẾT QUẢ XÉT NGHIỆM",font=fb,fill="black")
    d.text((50,100),"Họ và tên: TRẦN MINH HOÀNG        Giới tính: Nam      Năm sinh: 1961",font=f,fill="black")
    d.text((50,138),"Ngày lấy mẫu: 12/12/2026 07:40      Chẩn đoán: Bệnh mạch vành",font=f,fill="black")
    y=200
    hdr = {"A":["STT","Yêu cầu xét nghiệm","Kết quả","Đơn vị","Khoảng tham chiếu"],
           "B":["STT","Yêu cầu xét nghiệm","Kết quả","Khoảng tham chiếu","Đơn vị"]}[layout]
    xs=[40,110,560,720,930]
    d.line((40,y-6,1200,y-6),fill="black",width=2)
    for x,h in zip(xs,hdr): d.text((x,y),h,font=fh,fill="black")
    y+=40; d.line((40,y-4,1200,y-4),fill="black",width=2)
    n=0
    for r in rows:
        if len(r)==1:
            d.text((110,y),r[0],font=fh,fill="black"); y+=42; continue
        n+=1; name,res,unit,ref=r
        d.text((xs[0],y),str(n),font=f,fill="black"); d.text((xs[1],y),name,font=f,fill="black")
        d.text((xs[2],y),res,font=f,fill="black")
        if layout=="A": d.text((xs[3],y),unit,font=f,fill="black"); d.text((xs[4],y),ref,font=f,fill="black")
        else: d.text((xs[3],y),ref,font=f,fill="black"); d.text((xs[4],y),unit,font=f,fill="black")
        y+=40
    d.text((60,y+40),"Ghi chú: Kết quả chỉ có giá trị trên mẫu thử.      Trưởng khoa                Người thực hiện",font=f,fill="black")
    if degrade:
        img=img.rotate(1.2,expand=True,fillcolor="white",resample=Image.BICUBIC)
        img=img.filter(ImageFilter.GaussianBlur(0.9))
        a=np.array(img).astype(float)
        h,w,_=a.shape
        grad=np.linspace(0.78,1.05,w)[None,:,None]    # bóng đổ ngang
        a=a*grad+np.random.normal(0,5,a.shape)
        img=Image.fromarray(np.clip(a,0,255).astype("uint8")).resize((int(w*0.7),int(h*0.7)))
        img.save(out,quality=55)
    else: img.save(out)
rows=[("HUYẾT HỌC — Tổng phân tích tế bào máu ngoại vi",),
("WBC (Số lượng bạch cầu)","8,95","G/L","4.0 - 10.0"),
("- NEU %","62,4","%","45 - 75"),("- NEU #","5,59","G/L","1.8 - 7.5"),
("- LYM %","28,1","%","20 - 45"),("- MONO %","6,2 (H)","%","< 10"),
("- EOS %","2,8","%","0.1 - 10"),("- BASO %","0,5","%","< 2"),
("RBC (Số lượng hồng cầu)","4,06 (L)","T/L","4.4 - 5.9"),
("HGB (Hemoglobin)","131 (L)","g/L","136 - 175"),
("HCT (Hematocrit)","0,402","L/L","0.41 - 0.53"),
("MCV (Thể tích trung bình HC)","99,0 (H)","fL","84 - 92"),
("MCH (Lượng HGB trung bình)","32,3","pg","28 - 32"),
("MCHC (Nồng độ HGB trung bình)","326","g/L","320 - 360"),
("RDW-CV","13,5","%","11 - 16"),("RDW-SD","44,1","fL","35 - 46"),
("PLT (Số lượng tiểu cầu)","317","G/L","150 - 400"),("MPV","8,4","fL","5 - 20"),
("SINH HÓA MÁU",),
("Glucose","7,2 (H)","mmol/L","3,9 - 6,4"),("Ure","6,8","mmol/L","2,5 - 7,5"),
("Creatinin","108 (H)","µmol/L","62 - 106"),("eGFR (CKD-EPI)","68","mL/ph/1.73m²","≥ 90"),
("Cholesterol toàn phần","5,6 (H)","mmol/L","3,9 - 5,2"),("Triglycerid","2,1 (H)","mmol/L","0,46 - 1,88"),
("HDL-C","0,95","mmol/L","≥ 0,9"),("LDL-C","3,7 (H)","mmol/L","≤ 3,4"),
("Na+","133 (L)","mmol/L","135 - 145"),("K+","4,6","mmol/L","3,5 - 5,0"),("Cl-","99","mmol/L","98 - 106"),
("hs-Troponin T","32","ng/L","< 14"),("CK-MB","41","U/L","≤ 24"),("NT-proBNP","1450","pg/mL","< 125")]
random.seed(3); np.random.seed(3)
sheet(rows,"A","real_A_clean.png",False)
sheet(rows,"B","real_B_degraded.jpg",True)

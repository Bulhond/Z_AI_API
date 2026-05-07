import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  async create(createUserDto: any) {
    return this.prisma.user.create({
      data: createUserDto as any, 
    });
  }

  async findAll() {
    return this.prisma.user.findMany({
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        orgAssignment: {
          select: { position: true, section: true }
        }
      },
    });
  }

  async findOne(id: number) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      include: {
        address: true,
        bankDetails: true,
        orgAssignment: true,
        contract: true,
        orderData: true,
        equipment: true,
        documents: true,
        vacations: true,
        schedules: true,
        acts: true,
      },
    });

    if (!user) {
      throw new NotFoundException(`Сотрудник с ID ${id} не найден`);
    }
    return user;
  }

  async update(id: number, updateUserDto: any) {
    const { orgAssignment, contract, orderData, ...userData } = updateUserDto;

    const cleanData = (data: any) => {
      if (!data) return null;
      const cleaned = { ...data };
      delete cleaned.id;
      delete cleaned.userId;
      
      Object.keys(cleaned).forEach(key => {
        if (cleaned[key] === '') {
          cleaned[key] = null;
        } else if (key.toLowerCase().includes('date') && cleaned[key]) {
          cleaned[key] = new Date(cleaned[key]);
        }
      });
      return cleaned;
    };

    return this.prisma.user.update({
      where: { id },
      data: {
        ...userData,
        ...(orgAssignment && {
          orgAssignment: { upsert: { create: cleanData(orgAssignment), update: cleanData(orgAssignment) } },
        }),
        ...(contract && {
          contract: { upsert: { create: cleanData(contract), update: cleanData(contract) } },
        }),
        ...(orderData && {
          orderData: { upsert: { create: cleanData(orderData), update: cleanData(orderData) } },
        }),
      },
    });
  }

  async remove(id: number) {
    return this.prisma.user.delete({
      where: { id },
    });
  }

  async addEquipment(userId: number, equipmentData: any) {
    return this.prisma.equipment.create({
      data: {
        ...equipmentData,
        issueDate: equipmentData.issueDate ? new Date(equipmentData.issueDate) : null,
        returnDate: equipmentData.returnDate ? new Date(equipmentData.returnDate) : null,
        userId: userId,
      },
    });
  }

  async addVacation(userId: number, vacationData: any) {
    return this.prisma.vacation.create({
      data: {
        ...vacationData,
        startDate: vacationData.startDate ? new Date(vacationData.startDate) : null,
        endDate: vacationData.endDate ? new Date(vacationData.endDate) : null,
        userId: userId,
      },
    });
  }

  async addDocument(userId: number, docData: any) {
    return this.prisma.document.create({
      data: {
        docType: docData.docType,
        docNumber: docData.docNumber,
        issuedBy: docData.issuedBy,
        issueDate: docData.issueDate ? new Date(docData.issueDate) : null,
        fileUrl: docData.fileUrl,
        userId: userId,
      },
    });
  }

  async addAct(userId: number, actData: any) {
    return this.prisma.act.create({
      data: {
        ...actData,
        tzDate: actData.tzDate ? new Date(actData.tzDate) : null,
        actDate: actData.actDate ? new Date(actData.actDate) : null,
        userId: userId,
      },
    });
  }

  async addSchedule(userId: number, scheduleData: any) {
    return this.prisma.schedule.create({
      data: {
        dayName: scheduleData.dayName,
        startTime: scheduleData.startTime,
        endTime: scheduleData.endTime,
        isDayOff: Boolean(scheduleData.isDayOff),
        userId: userId,
      },
    });
  }

  async terminate(id: number, terminateData: any) {
    return this.prisma.user.update({
      where: { id },
      data: {
        status: 'Уволен',
        dismissalDate: terminateData.dismissalDate ? new Date(terminateData.dismissalDate) : null,
      },
    });
  }
}